'use strict';

// Memda maintenance actions (the last caller moved here).
//
// These four operations existed only as MCP tools — `memda_rebuild_source_index`,
// `memda_repair_status`, `dedup_scan`, `export_brain` — with their bodies inline in
// mcp-server.js's executeTool() switch. The System surface exposes the same four as
// `POST /api/memda/system/maintenance/:action`, so the bodies live HERE once.
// All four were removed from the MCP surface, so http/system-api.js's route is now the
// only caller; the result shapes are unchanged.
//
// The implementation modules are resolved lazily through `deps` so a caller can hand in an
// already-warmed module. The HTTP route passes nothing, so it pays one normal lazy require
// on the first operator action, exactly like every other lazily-required ops module under
// http/ — never inside a foreground MCP request (the MCP-side warm-ups were deleted
// along with the handlers that needed them).
//
// Two of the four keep their original `try/catch -> { error }` envelope verbatim: a
// missing/broken optional module is reported in the result, not thrown at the caller.
//
// `requireWriteConfirmation` also lives here — for `rebuild-source-index` it is the
// route's write gate, and its message still names the tool the operation came from.

const ACTION_NAMES = Object.freeze([
  'rebuild-source-index',
  'repair-scan',
  'dedup-scan',
  'export-brain',
]);

const DEDUP_DEFAULT_THRESHOLD = 0.85;
const DEDUP_DEFAULT_LIMIT = 200;
const DEDUP_DETAIL_LIMIT = 10;
const REPAIR_SCAN_DEFAULT_LIMIT = 50;
const REPAIR_SCAN_MAX_LIMIT = 500;

// Moved verbatim from mcp-server.js (it was defined next to the tool it served).
function clampLimit(value, fallback, max) {
  const n = Number(value || fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), max);
}

// Moved verbatim from mcp-server.js: at most `limit` issues (500 max unless
// include_all), plus the sample/truncated/total trio the tool always answered with.
function compactRepairScan(scan = {}, { limit = REPAIR_SCAN_DEFAULT_LIMIT, include_all = false } = {}) {
  const issues = Array.isArray(scan.issues) ? scan.issues : [];
  const cap = include_all ? issues.length : clampLimit(limit, REPAIR_SCAN_DEFAULT_LIMIT, REPAIR_SCAN_MAX_LIMIT);
  const sample = issues.slice(0, cap);
  return {
    ...scan,
    issues: sample,
    issues_sample: sample,
    issues_truncated: sample.length < issues.length,
    total_issues: issues.length,
  };
}

// Moved verbatim from mcp-server.js — the write gate every destructive MCP tool calls first.
function requireWriteConfirmation(toolName, args = {}) {
  if (args.dry_run === true || args.confirm_write === true) return;
  throw new Error(`${toolName} writes Memda or CTM state. Run with dry_run=true first, or set confirm_write=true to apply changes.`);
}

// dedup_scan — `utils/dedup.findDuplicates`, always a dry run (the tool only ever reported).
async function dedupScan(args = {}, deps = {}) {
  try {
    const dedup = deps.dedup || require('../utils/dedup');
    const result = await dedup.findDuplicates({
      threshold: args.threshold || DEDUP_DEFAULT_THRESHOLD,
      limit: args.limit || DEDUP_DEFAULT_LIMIT,
      dryRun: true,
    });
    return {
      groups: result.groups?.length || 0,
      // `findDuplicates` reports the duplicate count as `stats.duplicates`; the tool's
      // former inline body read a `result.totalDuplicates` that has never existed, so
      // this field was a constant 0 in every dedup_scan answer. Fixed at the root now
      // that there is one implementation.
      total_duplicates: result.stats?.duplicates || result.totalDuplicates || 0,
      details: (result.groups || []).slice(0, DEDUP_DETAIL_LIMIT),
    };
  } catch (err) {
    return { error: err.message };
  }
}

// export_brain — `utils/exporter.exportBrain` with the tool's own defaults.
function exportBrain(args = {}, deps = {}) {
  try {
    const exporter = deps.exporter || require('../utils/exporter');
    return exporter.exportBrain({ domain: args.domain, format: args.format || 'markdown' });
  } catch (err) {
    return { error: err.message };
  }
}

// memda_repair_status — `utils/repair.scanIntegrity` plus the compacted sample.
function repairScan(args = {}, deps = {}) {
  const repair = deps.repairUtils || require('../utils/repair');
  return compactRepairScan(repair.scanIntegrity(), {
    limit: args.limit,
    include_all: args.include_all,
  });
}

// memda_rebuild_source_index — write-confirmed; `dry_run: true` reports without writing.
function rebuildSourceIndex(args = {}, deps = {}) {
  requireWriteConfirmation('memda_rebuild_source_index', args);
  const { rebuildSourceIndex: rebuild } = deps.sourceIndexer || require('../memory/source-indexer');
  return rebuild({
    brain: deps.brain,
    sourceId: args.source_id || '',
    dryRun: Boolean(args.dry_run),
  });
}

// `POST /api/memda/system/maintenance/:action` dispatch. Unknown actions return
// undefined so the HTTP layer can answer 404 without a second name table.
function runMaintenanceAction(action, args = {}, deps = {}) {
  switch (action) {
    case 'rebuild-source-index': return rebuildSourceIndex(args, deps);
    case 'repair-scan': return repairScan(args, deps);
    case 'dedup-scan': return dedupScan(args, deps);
    case 'export-brain': return exportBrain(args, deps);
    default: return undefined;
  }
}

module.exports = {
  ACTION_NAMES,
  clampLimit,
  compactRepairScan,
  requireWriteConfirmation,
  dedupScan,
  exportBrain,
  repairScan,
  rebuildSourceIndex,
  runMaintenanceAction,
};
