'use strict';

function boundedJson(value, maxBytes, fallback) {
  let candidate = value;
  let json = JSON.stringify(candidate);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;
  if (Array.isArray(candidate)) {
    candidate = candidate.slice();
    while (candidate.length > 0) {
      candidate.shift();
      json = JSON.stringify(candidate);
      if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;
    }
  } else if (candidate && typeof candidate === 'object') {
    const bounded = { truncated: true };
    for (const [key, raw] of Object.entries(candidate)) {
      const valueText = typeof raw === 'string' ? raw : JSON.stringify(raw);
      bounded[String(key).slice(0, 80)] = String(valueText || '').slice(0, 256);
      json = JSON.stringify(bounded);
      if (Buffer.byteLength(json, 'utf8') > maxBytes) {
        delete bounded[String(key).slice(0, 80)];
        break;
      }
    }
    return JSON.stringify(bounded);
  }
  return JSON.stringify(fallback);
}

function persistProjectionManifest(db, sessionId, manifest) {
  if (!db || !sessionId || !manifest) return null;
  const next = { ...manifest, builtAt: manifest.builtAt || new Date().toISOString() };
  const columns = new Set(
    db.prepare('PRAGMA table_info(memda_history_projection_manifests)').all().map((row) => row.name),
  );
  const diagnostics = boundedJson(next.diagnostics || null, 2048, null);
  const checkpoints = boundedJson(
    Array.isArray(next.checkpoints) ? next.checkpoints : [],
    64 * 1024,
    [],
  );
  const supportsRepairEvidence = columns.has('diagnostics') && columns.has('checkpoints');
  const manifestColumns = [
    'ctm_session_id', 'projector_version', 'status', 'projection_epoch', 'row_generation',
    'row_count', 'prompt_count', 'identity_digest', 'root_count', 'dangling_parent_count',
  ];
  const args = [
    String(sessionId), next.projectorVersion, next.status, next.projectionEpoch,
    Number(next.rowGeneration || 0), next.rowCount, next.promptCount,
    next.identityDigest, next.rootCount, next.danglingParentCount,
  ];
  if (columns.has('adopted_parent_count')) {
    manifestColumns.push('adopted_parent_count');
    args.push(Number(next.adoptedParentCount || 0));
  }
  manifestColumns.push(
    'cycle_count', 'duplicate_identity_count', 'head_uuid', 'built_at', 'error',
  );
  args.push(
    next.cycleCount, next.duplicateIdentityCount, next.headUuid, next.builtAt, next.error || '',
  );
  if (supportsRepairEvidence) args.push(diagnostics, checkpoints);
  if (supportsRepairEvidence) manifestColumns.push('diagnostics', 'checkpoints');
  // External referent columns — guarded the same way as every other
  // column here so old schemas (and lightweight test fixtures) keep working untouched.
  if (columns.has('source_hwm_bytes') && columns.has('source_ref') && columns.has('prior_row_count')) {
    manifestColumns.push('source_hwm_bytes', 'source_ref', 'prior_row_count');
    args.push(
      Number(next.sourceHwmBytes || 0),
      String(next.sourceRef || ''),
      Number(next.priorRowCount || 0),
    );
  }
  const updateColumns = manifestColumns.filter((column) => column !== 'ctm_session_id');
  const statement = db.prepare(`INSERT INTO memda_history_projection_manifests (
    ${manifestColumns.join(', ')}
  ) VALUES (${manifestColumns.map(() => '?').join(', ')})
  ON CONFLICT(ctm_session_id) DO UPDATE SET
    ${updateColumns.map((column) => `${column}=excluded.${column}`).join(', ')}`);
  statement.run(...args);
  return next;
}

module.exports = { boundedJson, persistProjectionManifest };
