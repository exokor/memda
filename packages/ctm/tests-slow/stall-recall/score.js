'use strict';

/*
 * score.js — the pure scorer for the stall-recall experiment.
 *
 * Given (a) the injections the harness performed (each a known main-loop block with its true
 * measured duration) and (b) the raw evidence every product surface recorded, it returns the
 * recall matrix: per-surface detection, sizing error, attribution.
 *
 * The scratch version of this experiment counted a surface as "detected" whenever it returned
 * ANY value or ANY new row; the lead's re-score showed that overstated recall badly (a
 * status endpoint whose p99 never left 24–48 ms was scored 27/27). The rule here is the
 * corrected one:
 *
 *   DETECTION  a surface detected an injection only if it holds a record whose time window
 *              overlaps the injection AND whose content is ABOUT a main-loop stall. A status
 *              endpoint that merely returned a value is NOT a detection, and neither is an
 *              unrelated periodic row (host-threadpool, server-memory, ...) that happens to
 *              fall inside the window.
 *   SIZING     |reported - truth| / truth is computed only where the surface reports a
 *              duration (a numeric `ms`) for that stall.
 *   ATTRIBUTION true only when the record's content NAMES the injected kind of work or the
 *              injecting function.
 *
 * Pure: no I/O, no clock, no environment. Both callers (run.js today, tests later) pass data.
 */

// The status surface is reported as a VALUE and is never a detection on its own; it only counts
// when the value crosses its alarm threshold (lib/golden-signals.js).
const STATUS_SURFACE = 'services-status.golden_signals.event_loop_p99_ms';
const ALARM_THRESHOLD_MS = 1000;

// Periodic background rows that ride the same tables but say nothing about a main-loop stall.
// A record carrying one of these event names is never a detection, whatever its window.
const UNRELATED_EVENTS = Object.freeze([
  'host-threadpool',
  'server-memory',
  'client-memory',
  'uploads-degraded',
  'conversation-import-complete',
]);

// Evidence-record content that identifies a real main-loop-stall record: the persisted
// `mainloop-stall` event, the watchdog console line, and the in-memory incident ring.
const STALL_EVENT = 'mainloop-stall';
const STALL_LINE_RE = /\[main-stall\]\s+main heartbeat delayed/i;

// The nine injected kinds and the words that would attribute them. A record attributes an
// injection when its text names the kind of work (or the injecting function) that was run.
const DEFAULT_KIND_PATTERNS = Object.freeze({
  S1a: /busy|spin|javascript|cpu|synchronous js/i,
  S1b: /busy|spin|javascript|cpu|synchronous js/i,
  S2: /execfilesync|child_process|exec|sleep/i,
  S3: /json|serial/i,
  S4: /readfilesync|writefilesync|file io|fs\.|disk/i,
  S5: /sqlite|\bcte\b|recursive|database|\bdb\b/i,
  S6: /\bgc\b|garbage|alloc/i,
  S7: /spawn|fork|execfile|child/i,
  S8: /eval-injected|instrumented|op:/i,
});

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// The [start, end] epoch-ms window of one injection or one evidence record. A point record
// (no endAt) is a zero-width window at `at`.
function recordWindow(record) {
  const at = finiteOrNull(record && record.at);
  if (at === null) return null;
  const end = finiteOrNull(record && record.endAt);
  const finish = end === null ? at : end;
  return [Math.min(at, finish), Math.max(at, finish)];
}

function windowsOverlap(a, b) {
  if (!a || !b) return false;
  return a[0] <= b[1] && b[0] <= a[1];
}

// Is this evidence record about a main-loop stall? See the header comment for the rule.
function isStallRecord(record) {
  if (!record || typeof record !== 'object') return false;
  const surface = String(record.surface || '');
  if (surface === STATUS_SURFACE) {
    const value = finiteOrNull(record.valueMs);
    return value !== null && value > ALARM_THRESHOLD_MS; // a bare value is not a detection
  }
  const event = String(record.event || '');
  if (event && UNRELATED_EVENTS.includes(event)) return false; // unrelated periodic row
  if (event === STALL_EVENT) return true;
  if (record.kind === 'main-stall-log') return true;
  if (record.kind === 'event-loop-incident') return true;
  const text = String(record.text || '');
  return STALL_LINE_RE.test(text);
}

function median(sortedAsc) {
  const n = sortedAsc.length;
  if (!n) return null;
  const mid = Math.floor(n / 2);
  return n % 2 ? sortedAsc[mid] : (sortedAsc[mid - 1] + sortedAsc[mid]) / 2;
}

function medianOf(values) {
  return median(values.slice().sort((a, b) => a - b));
}

// --- the scorer ---------------------------------------------------------------------------
// injections: [{ kind, rep?, truthMs }]
// records:    [{ surface, at, endAt?, ms?, valueMs?, event?, kind?, text? }]
function score({ injections = [], records = [], kindPatterns = DEFAULT_KIND_PATTERNS } = {}) {
  const surfaces = [...new Set(records.map((r) => String(r.surface || '(unknown)')))]
    .sort((a, b) => a.localeCompare(b) || 0);
  const kinds = [...new Set(injections.map((i) => String(i.kind)))].sort((a, b) => a.localeCompare(b));

  const perKindPerSurface = {};
  const perSurface = {};
  for (const s of surfaces) perSurface[s] = { detected: 0, total: 0, recall: 0 };
  for (const k of kinds) {
    perKindPerSurface[k] = {};
    for (const s of surfaces) perKindPerSurface[k][s] = { detected: 0, total: 0, medianReportedMs: null };
  }

  const allSizingRatios = [];
  const perInjection = [];
  let attributed = 0;

  injections.forEach((inj, index) => {
    const truthMs = finiteOrNull(inj.truthMs);
    const injWindow = recordWindow({ at: inj.t0, endAt: inj.t1 != null ? inj.t1 : inj.t0 });
    const detectedBy = [];
    const pattern = kindPatterns[inj.kind] || null;

    for (const surface of surfaces) {
      const surfaceRecords = records.filter((r) => String(r.surface || '(unknown)') === surface);
      const hits = surfaceRecords.filter((r) => isStallRecord(r) && windowsOverlap(recordWindow(r), injWindow));
      const cell = perKindPerSurface[inj.kind][surface];
      cell.total += 1;
      perSurface[surface].total += 1;
      if (hits.length) {
        cell.detected += 1;
        perSurface[surface].detected += 1;
        detectedBy.push(surface);
      }
      const reported = hits.map((h) => finiteOrNull(h.ms)).filter((v) => v !== null);
      if (reported.length) cell.medianReportedMs = medianOf(reported);
      if (truthMs && truthMs > 0) {
        for (const ms of reported) allSizingRatios.push(Math.abs(ms - truthMs) / truthMs);
      }
    }

    const detectedRecords = records.filter((r) => detectedBy.includes(String(r.surface || '(unknown)')) && isStallRecord(r));
    const named = !!pattern && detectedRecords.some((r) => pattern.test(String(r.text || '')));
    if (named) attributed += 1;

    perInjection.push({
      kind: inj.kind,
      rep: inj.rep != null ? inj.rep : index + 1,
      truthMs,
      detected: detectedBy.length > 0,
      detectedBy,
      attributed: named,
    });
  });

  for (const s of surfaces) {
    perSurface[s].recall = perSurface[s].total ? perSurface[s].detected / perSurface[s].total : null;
  }

  const anySurfaceDetected = perInjection.filter((i) => i.detected).length;

  return {
    injections: injections.length,
    surfaces,
    kinds,
    alarmThresholdMs: ALARM_THRESHOLD_MS,
    perKindPerSurface,
    perSurface,
    anySurfaceRecall: injections.length ? anySurfaceDetected / injections.length : null,
    sizingErrorMedian: allSizingRatios.length ? medianOf(allSizingRatios) : null,
    sizingSamples: allSizingRatios.length,
    attributionRecall: injections.length ? attributed / injections.length : null,
    perInjection,
  };
}

function renderMarkdown(matrix, meta = {}) {
  const lines = [];
  lines.push('# Stall-recall matrix (re-scored by the corrected rule)');
  lines.push('');
  if (meta.port != null) lines.push(`- dev port: **${meta.port}** (primary 3456/3457 never contacted)`);
  if (meta.dataDir) lines.push(`- dev data dir: **${meta.dataDir}**`);
  lines.push(`- injections: ${matrix.injections}; kinds: ${matrix.kinds.length}; surfaces: ${matrix.surfaces.length}`);
  lines.push('- detection = a record overlapping the injection whose content is about a main-loop stall '
    + '(a bare status value and an unrelated periodic row do not count)');
  lines.push('');
  lines.push('| kind | ' + matrix.surfaces.join(' | ') + ' |');
  lines.push('| --- ' + '| --- '.repeat(matrix.surfaces.length) + '|');
  for (const kind of matrix.kinds) {
    const cells = matrix.surfaces.map((s) => {
      const c = matrix.perKindPerSurface[kind][s];
      const med = c.medianReportedMs == null ? '-' : c.medianReportedMs;
      return `${c.detected}/${c.total} (${med})`;
    });
    lines.push(`| ${kind} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('## The three numbers');
  lines.push('');
  lines.push(`- detection recall (any surface): ${matrix.anySurfaceRecall == null ? 'n/a' : (matrix.anySurfaceRecall * 100).toFixed(1) + '%'}`
    + ` — per surface: ${matrix.surfaces.map((s) => `${s} ${matrix.perSurface[s].recall == null ? 'n/a' : Math.round(matrix.perSurface[s].recall * 100) + '%'}`).join(', ')}`);
  lines.push(`- sizing error (median |reported − truth| / truth over ${matrix.sizingSamples} numeric reports): ${matrix.sizingErrorMedian == null ? 'n/a' : matrix.sizingErrorMedian.toFixed(3)}`);
  lines.push(`- attribution recall (share of injections whose detected content names the work): ${matrix.attributionRecall == null ? 'n/a' : (matrix.attributionRecall * 100).toFixed(1) + '%'}`);
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  score,
  renderMarkdown,
  isStallRecord,
  recordWindow,
  windowsOverlap,
  STATUS_SURFACE,
  ALARM_THRESHOLD_MS,
  UNRELATED_EVENTS,
  DEFAULT_KIND_PATTERNS,
};
