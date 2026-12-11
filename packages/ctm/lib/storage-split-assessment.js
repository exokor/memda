'use strict';

const ARCHIVE_OBJECT_RE = /(?:^|_)(?:session_messages?|transcript_events?|runtime_events?|approval_observations?|fts)(?:_|$)/i;

function classifyStorageObject(name) {
  const value = String(name || '');
  if (!value || value.startsWith('sqlite_')) return 'other';
  return ARCHIVE_OBJECT_RE.test(value) ? 'archive' : 'control';
}

function _improvementPct(before, after) {
  const baseline = Number(before);
  const measured = Number(after);
  if (!(baseline > 0) || !(measured >= 0)) return null;
  return ((baseline - measured) / baseline) * 100;
}

function buildStorageSplitAssessment(input = {}) {
  const objects = Array.isArray(input.objects) ? input.objects : [];
  const bytesByDomain = { control: 0, archive: 0, other: 0 };
  const objectRows = objects.map((row) => {
    const domain = classifyStorageObject(row?.name);
    const bytes = Math.max(0, Number(row?.bytes) || 0);
    bytesByDomain[domain] += bytes;
    return { ...row, bytes, domain };
  });
  const baseline = input.baseline && typeof input.baseline === 'object' ? input.baseline : null;
  const prototype = input.prototype && typeof input.prototype === 'object' ? input.prototype : null;
  const correlation = Number(input.archiveGrowthCorrelation);
  const hotControlP95ImprovementPct = _improvementPct(
    baseline?.hotControlP95Ms,
    prototype?.hotControlP95Ms,
  );
  const residentPagesImprovementPct = _improvementPct(
    baseline?.residentPages,
    prototype?.residentPages,
  );

  let reason = 'material_improvement_met';
  let recommendation = 'proceed';
  if (!baseline || !prototype
      || hotControlP95ImprovementPct == null || residentPagesImprovementPct == null) {
    recommendation = 'wait';
    reason = 'prototype_measurements_missing';
  } else if (!Number.isFinite(correlation) || correlation < 0.5) {
    recommendation = 'wait';
    reason = 'archive_growth_not_causal';
  } else if (Math.max(hotControlP95ImprovementPct, residentPagesImprovementPct) < 20) {
    recommendation = 'wait';
    reason = 'material_improvement_not_met';
  }

  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    recommendation,
    decision: {
      reason,
      archiveGrowthCorrelation: Number.isFinite(correlation) ? correlation : null,
      materialImprovementThresholdPct: 20,
      hotControlP95ImprovementPct,
      residentPagesImprovementPct,
    },
    bytesByDomain,
    objects: objectRows,
    latencyByTable: Array.isArray(input.latencyByTable) ? input.latencyByTable : [],
    pageFaultsByOp: Array.isArray(input.pageFaultsByOp) ? input.pageFaultsByOp : [],
    writesByTable: input.writesByTable && typeof input.writesByTable === 'object'
      ? input.writesByTable
      : {},
    crossDomainTransactions: Array.isArray(input.crossDomainTransactions)
      ? input.crossDomainTransactions.map(String)
      : [],
    cacheProxies: input.cacheProxies && typeof input.cacheProxies === 'object'
      ? input.cacheProxies
      : {},
    migrationContract: 'journal-outbox-by-generation',
  };
}

module.exports = { classifyStorageObject, buildStorageSplitAssessment };
