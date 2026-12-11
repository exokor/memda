'use strict';

// Migration 77 body, split out of
// brain/migrations.js (a file-size-frozen file). DML only: the `seeded_at` column DDL stays in the
// migration ladder entry itself.
//
// Folds the fallback list into ONE stored layer ('effective') for policy 'default': raw rows (circuit /
// health state is never consulted), enabled only, dropping routes whose provider row is gone, deduping by
// identity (provider_id || runtime_type || provider_type) keeping the first, renumbering 1..n, then
// retiring the 'generated'/'user' layers. seeded_at is stamped only when rows remain (an empty list stays
// unseeded and seeds on the next owner boot / default change / reset). Idempotent: a rerun re-folds an
// already-clean list to itself and keeps the first stamp.
function foldFallbackList(d) {
  const policyId = 'default';
  const hasProvider = d.prepare('SELECT 1 FROM model_providers WHERE id = ?');
  const effective = d.prepare(
    "SELECT rowid AS _rid, * FROM model_routing_policy_routes WHERE policy_id = ? AND source = 'effective' AND enabled = 1 ORDER BY route_order, rowid"
  ).all(policyId);
  const seen = new Set();
  const keep = [];
  for (const row of effective) {
    if (row.provider_id && !hasProvider.get(row.provider_id)) continue;
    const identity = row.provider_id || row.runtime_type || row.provider_type;
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    keep.push(row);
  }
  d.prepare("DELETE FROM model_routing_policy_routes WHERE policy_id = ? AND source = 'effective' AND enabled = 0").run(policyId);
  const drop = effective.filter((row) => !keep.includes(row));
  const deleteRow = d.prepare('DELETE FROM model_routing_policy_routes WHERE rowid = ?');
  for (const row of drop) deleteRow.run(row._rid);
  // Two passes so the (policy_id, source, route_order) key never collides mid-renumber: first move
  // every kept row past the highest surviving route_order (so a still-there original order can never
  // equal a staged one), then renumber it in for real.
  const stagingOffset = keep.reduce((max, row) => Math.max(max, row.route_order), 0) + 1;
  const renumber = d.prepare('UPDATE model_routing_policy_routes SET route_order = ?, role = ? WHERE rowid = ?');
  keep.forEach((row, i) => renumber.run(stagingOffset + i, i === 0 ? 'primary' : 'fallback', row._rid));
  keep.forEach((row, i) => renumber.run(i + 1, i === 0 ? 'primary' : 'fallback', row._rid));
  const retired = d.prepare("DELETE FROM model_routing_policy_routes WHERE source IN ('generated', 'user')").run().changes;
  let stampedNow = false;
  if (keep.length) {
    d.prepare("INSERT OR IGNORE INTO model_routing_policies (id, updated_at) VALUES (?, datetime('now'))").run(policyId);
    const before = d.prepare('SELECT seeded_at FROM model_routing_policies WHERE id = ?').get(policyId);
    if (!before || !before.seeded_at) stampedNow = true;
    d.prepare('UPDATE model_routing_policies SET seeded_at = COALESCE(seeded_at, ?) WHERE id = ?').run(new Date().toISOString(), policyId);
  }
  // Log only when this run actually changed something — a fresh DB with zero routes must print nothing.
  if (drop.length > 0 || retired > 0 || stampedNow) {
    console.log(`[migration 77] fallback list: kept ${keep.length} route(s), dropped ${drop.length} dead/duplicate, retired ${retired} generated/user row(s)${keep.length ? ', seeded_at stamped' : ', left unseeded'}`);
  }
}

module.exports = { foldFallbackList };
