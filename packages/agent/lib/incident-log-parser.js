'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

async function parseIncidentLogs(paths, filters = {}) {
  const summary = {
    generation: filters.generation || null,
    role: filters.role || null,
    db_identity: filters.dbIdentity || null,
    records: 0,
    malformed: 0,
    max_delay_ms: 0,
    by_classification: {},
    incident_ids: [],
  };
  for (const filePath of Array.isArray(paths) ? paths : [paths]) {
    if (!filePath) continue;
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); }
      catch { summary.malformed += 1; continue; }
      if (filters.generation && record.generation !== filters.generation) continue;
      if (filters.role && record.role !== filters.role) continue;
      if (filters.dbIdentity && record.db_identity !== filters.dbIdentity) continue;
      summary.records += 1;
      summary.max_delay_ms = Math.max(summary.max_delay_ms, Number(record.delay_ms ?? record.delayMs) || 0);
      const classification = String(record.classification || 'unknown');
      summary.by_classification[classification] = (summary.by_classification[classification] || 0) + 1;
      if (record.id != null) summary.incident_ids.push(String(record.id));
    }
  }
  summary.incident_ids.sort();
  return summary;
}

function reconcileIncidentSummary(summary, health = {}) {
  const ring = health?.event_loop?.incidents || health?.incidents || {};
  const expected = Number(ring.recorded ?? ring.total ?? ring.incidents?.length) || 0;
  const generation = ring.generation || summary.generation || null;
  const ringIds = (ring.incidents || []).map((incident) => String(incident.id)).sort();
  const parsedIds = new Set(summary.incident_ids || []);
  const missing = ringIds.filter((id) => !parsedIds.has(id));
  return {
    generation,
    parsed: Number(summary.records) || 0,
    health_total: expected,
    exact: summary.generation === generation && summary.records === expected && missing.length === 0,
    missing_incident_ids: missing,
  };
}

module.exports = { parseIncidentLogs, reconcileIncidentSummary };
