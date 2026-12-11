'use strict';

// Every GET route that
// http/model-*.js serves under /api/models, classified by how its response size
// is bounded. tests/read-op-risk-table.test.js extracts the GET routes from the
// handler sources and fails when a route has no entry here or an entry matches
// no route, so a new unbounded read cannot be added without being named.
//
//   paged       the route uses the paged contract (lib/paged-list.js): page_size
//               is required, pages fit the per-page byte budget.
//   scoped      the request names what it wants (one id) and the response is
//               bounded by that.
//   aggregated  size depends on the number of providers or a fixed LIMIT, not on
//               the number of catalog models.
//   exempt      known unbounded-by-catalog route left as is; `reason` says why.
//
// Keys are the route path; a regex route is written with :param for each capture
// group, a startsWith route ends in `*`.
const MODEL_ADMIN_GET_ROUTE_CLASSES = Object.freeze({
  '/api/models/registry': { class: 'paged', reason: 'registryListResponse; page_size required (also with projection=worker); ids= is the scoped form' },
  '/api/models/pricing': { class: 'paged', reason: 'pricingListResponse; page_size required' },
  '/api/models/facts': { class: 'paged', reason: 'factsListResponse; page_size required; model_id= is the single-fact form' },
  '/api/models/coding-catalog': { class: 'paged', reason: 'codingCatalogResponse; page_size required' },

  '/api/models/workflows/:param': { class: 'scoped', reason: 'one workflow id' },
  '/api/models/workflows/:param/runs': { class: 'scoped', reason: 'runs of one workflow id' },
  '/api/models/workflow-runs/:param': { class: 'scoped', reason: 'one workflow run id' },
  '/api/models/workflows/:param/bandit': { class: 'scoped', reason: 'bandit state of one workflow id' },
  '/api/models/workflows/:param/launch': { class: 'scoped', reason: 'launch state of one workflow id' },
  '/api/models/workflow-runs/:param/:param': { class: 'scoped', reason: 'one run id; the only GET action is events' },
  '/api/models/workflows/:param/export': { class: 'scoped', reason: 'one workflow id' },
  '/api/models/gateways/portkey/:param': { class: 'scoped', reason: 'one gateway id' },
  '/api/models/scorecard/examples': { class: 'scoped', reason: 'best/worst examples of the named model and task type' },
  '/api/models/scorecard/timeline': { class: 'scoped', reason: 'evaluation timeline of the named model over a day window' },
  '/api/models/shadow-results/*': { class: 'scoped', reason: 'one shadow result id' },

  '/api/models/providers': { class: 'aggregated', reason: 'one row per provider' },
  '/api/models/gateways': { class: 'aggregated', reason: 'one summary per gateway; model counts only' },
  '/api/models/route-groups': { class: 'aggregated', reason: 'one row per route group' },
  '/api/models/routing-policy': { class: 'aggregated', reason: 'one row per task type' },
  '/api/models/defaults': { class: 'aggregated', reason: 'one row per task type' },
  '/api/models/roles': { class: 'aggregated', reason: 'three roles plus one row per task; usage folded per role' },
  '/api/models/role-serving': { class: 'aggregated', reason: 'ledger calls grouped per role, pin source and model over a window' },
  '/api/models/tier-defaults': { class: 'aggregated', reason: 'one row per tier' },
  '/api/models/available-agents': { class: 'aggregated', reason: 'one row per coding agent' },
  '/api/models/coding-availability': { class: 'aggregated', reason: 'one row per provider' },
  '/api/models/health': { class: 'aggregated', reason: 'one system health summary' },
  '/api/models/local-runtime': { class: 'aggregated', reason: 'one local runtime summary' },
  '/api/models/ollama/models': { class: 'aggregated', reason: 'models installed in the local Ollama, not the registry' },
  '/api/models/ollama/library': { class: 'aggregated', reason: 'the static Ollama library list' },
  '/api/models/detect-keys': { class: 'aggregated', reason: 'one row per detected environment key' },
  '/api/models/shadow-config': { class: 'aggregated', reason: 'config plus counts' },
  '/api/models/promotion-log': { class: 'aggregated', reason: 'fixed LIMIT (default 20)' },
  '/api/models/identity/pending': { class: 'aggregated', reason: 'fixed LIMIT of 500 proposals with truncated and total' },
  '/api/models/identity/verify/status': { class: 'aggregated', reason: 'one verify status summary' },
  '/api/models/usage-summary': { class: 'aggregated', reason: 'a summary over usage records, not catalog rows' },
  '/api/models/session-token-summary': { class: 'aggregated', reason: 'a summary over session usage, not catalog rows' },
  '/api/models/workflows': { class: 'aggregated', reason: 'one row per workflow definition' },
  '/api/models/workflow-insights': { class: 'aggregated', reason: 'one summary over workflow runs' },
  '/api/models/workflow-suggestions': { class: 'aggregated', reason: 'suggestions for workflows, not catalog rows' },
  '/api/models/workflow-suggestion-history': { class: 'aggregated', reason: 'suggestion events for one suggestion' },

  '/api/models/identity': { class: 'exempt', reason: 'identity feed with its own bound (boundIdentityProjectionPayload truncates with an identity_truncated warning); out of the paged-list package scope' },
  '/api/models/scorecard': { class: 'exempt', reason: 'one row per model WITH evaluations in the window, so it follows usage, not the catalog; measured small at live scale' },
  '/api/models/scorecard/wins': { class: 'exempt', reason: 'win rates over evaluated models; follows usage, not the catalog' },
  '/api/models/task-scores': { class: 'exempt', reason: 'task scores of evaluated models; follows usage, not the catalog' },
  '/api/models/training-reviews': { class: 'exempt', reason: 'shadow-training review rows; follows shadow-training volume, not the catalog' },
  '/api/models/usage-ledger': { class: 'exempt', reason: 'usage ledger entries with a caller-supplied limit; follows usage volume, not the catalog' },
  '/api/models/gateways/portkey/:param/models': { class: 'exempt', reason: 'limit capped at 500 with offset; the caller walks it' },
});

module.exports = { MODEL_ADMIN_GET_ROUTE_CLASSES };
