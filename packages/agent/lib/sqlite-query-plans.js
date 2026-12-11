'use strict';

const ENTITY_REFERENCE_COUNTS_SQL = `
  WITH target AS (
    SELECT id FROM entities ORDER BY canonical_name LIMIT ?
  ), refs(entity_id) AS (
    SELECT k.subject_entity_id
    FROM target t
    JOIN knowledge k INDEXED BY idx_knowledge_subject_entity ON k.subject_entity_id = t.id
    WHERE k.status = 'active' AND k.subject_entity_id IS NOT NULL
    UNION ALL
    SELECT k.object_entity_id
    FROM target t
    JOIN knowledge k INDEXED BY idx_knowledge_object_entity ON k.object_entity_id = t.id
    WHERE k.status = 'active' AND k.object_entity_id IS NOT NULL
  )
  SELECT entity_id, COUNT(*) AS ref_count
  FROM refs
  WHERE entity_id IS NOT NULL
  GROUP BY entity_id
`;

const LATENCY_SENSITIVE_QUERIES = Object.freeze({
  entityReferenceCounts: {
    sql: ENTITY_REFERENCE_COUNTS_SQL,
    requiredIndexes: ['idx_knowledge_subject_entity', 'idx_knowledge_object_entity'],
    forbiddenPlanPatterns: [/\bSCAN\s+k\b/i],
  },
});

function assertExpectedPlan(name, rows) {
  const contract = LATENCY_SENSITIVE_QUERIES[name];
  if (!contract) throw new Error(`Unknown query plan contract: ${name}`);
  const detail = (Array.isArray(rows) ? rows : [])
    .map((row) => String(row.detail || Object.values(row || {}).at(-1) || ''))
    .join('\n');
  for (const index of contract.requiredIndexes) {
    if (!detail.includes(index)) throw new Error(`${name} plan does not use ${index}: ${detail}`);
  }
  for (const pattern of contract.forbiddenPlanPatterns) {
    if (pattern.test(detail)) throw new Error(`${name} plan violates ${pattern}: ${detail}`);
  }
  return { ok: true, detail };
}

module.exports = {
  ENTITY_REFERENCE_COUNTS_SQL,
  LATENCY_SENSITIVE_QUERIES,
  assertExpectedPlan,
};
