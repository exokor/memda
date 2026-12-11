'use strict';

// Pure helpers that keep a Microsoft Dev Tunnel on the relay cluster it last
// used. `devtunnel host <id>` lets the service pick a cluster on every start and
// the cluster is part of the public hostname, so a bare id can rotate the URL.

const CLUSTER_RE = /^[a-z0-9]{2,12}$/;

function clusterFromOrigin(origin) {
  const match = /^https:\/\/[a-z0-9-]+\.([a-z0-9]+)\.devtunnels\.ms(?:[/?#]|$)/i.exec(String(origin || '').trim());
  const cluster = match ? match[1].toLowerCase() : '';
  return CLUSTER_RE.test(cluster) ? cluster : '';
}

function normalizeId(value) {
  return String(value || '').trim().toLowerCase();
}

function pinnedHostTunnelId(tunnelId, previousState, options = {}) {
  if (options.pinCluster === false) return tunnelId;
  const prev = previousState || {};
  if (!normalizeId(tunnelId) || normalizeId(prev.tunnel_id) !== normalizeId(tunnelId)) return tunnelId;
  const explicit = String(options.cluster || '').trim().toLowerCase();
  const cluster = CLUSTER_RE.test(explicit) ? explicit : clusterFromOrigin(prev.origin);
  return cluster ? `${tunnelId}.${cluster}` : tunnelId;
}

const ORIGIN_MIGRATION_REQUIRED = 'devtunnel_origin_migration_required';
const ORIGIN_MIGRATION_REQUIRED_EVENT = 'origin_migration_required';

// Decide whether a failed host start can continue without rotating its public
// origin. A cluster-qualified ID cannot automatically fall back to the bare ID:
// that can change the hostname and invalidate saved clients and owner callbacks.
// Returns null when the existing failure path should continue; otherwise records
// the blocked migration and throws a migration-required error.
async function clusterPinFallback(err, tunnelId, options, deps) {
  const pin = pinnedHostTunnelId(tunnelId, deps.loadManagedTunnelState(options) || {}, options);
  if (pin === tunnelId || deps.isHeaderPassthroughHostFailure(err)) return null;
  try {
    await deps.appendManagedTunnelHostEvent({
      type: ORIGIN_MIGRATION_REQUIRED_EVENT,
      detail: `${pin} failed on its saved relay cluster; saved origin is preserved. Run a deliberate local migration before changing the tunnel cluster.`,
    }, options);
  } catch {
    console.warn('[devtunnel] host event could not be persisted');
  }
  const error = new Error(`Dev Tunnels cannot restart ${pin} on its saved relay cluster. The saved URL is preserved; deliberate local migration is required.`);
  error.code = ORIGIN_MIGRATION_REQUIRED;
  throw error;
}

module.exports = {
  clusterFromOrigin,
  pinnedHostTunnelId,
  clusterPinFallback,
};
