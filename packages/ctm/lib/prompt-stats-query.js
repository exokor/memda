'use strict';

function parseDomains(value) {
  try {
    const parsed = JSON.parse(value || '["general"]');
    return Array.isArray(parsed) && parsed.length ? parsed : ['general'];
  } catch {
    return ['general'];
  }
}

function queryPromptDomainStats(db, now = Date.now()) {
  const domains = {};
  for (const row of db.prepare('SELECT domain_tags FROM prompts').iterate()) {
    for (const domain of parseDomains(row.domain_tags)) {
      const key = String(domain || '').trim() || 'general';
      domains[key] = (domains[key] || 0) + 1;
    }
  }
  const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const recentPrompts = db.prepare('SELECT * FROM prompts ORDER BY updated_at DESC LIMIT 5').all();
  const staleCount = db.prepare(
    'SELECT COUNT(*) AS n FROM prompts WHERE updated_at < ? AND lifecycle_status != ?',
  ).get(thirtyDaysAgo, 'archived')?.n || 0;
  return { domains, recentPrompts, staleCount };
}

function queryPromptHarvestStats(db) {
  let state = null;
  try {
    state = db.prepare('SELECT * FROM harvest_state WHERE id = 1').get() || null;
  } catch {}
  const promptCount = db.prepare('SELECT COUNT(*) AS n FROM prompts').get()?.n || 0;
  const patternCount = db.prepare('SELECT COUNT(*) AS n FROM prompt_patterns').get()?.n || 0;
  const executionCount = db.prepare('SELECT COUNT(*) AS n FROM prompt_executions').get()?.n || 0;
  return {
    lastScanAt: state?.last_scan_at || null,
    filesScanned: state?.files_scanned || 0,
    promptsHarvested: state?.prompts_harvested || 0,
    promptCount,
    patternCount,
    executionCount,
  };
}

module.exports = { queryPromptDomainStats, queryPromptHarvestStats };
