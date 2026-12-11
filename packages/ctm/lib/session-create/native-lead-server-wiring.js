'use strict';

/**
 * The native-lead SERVER wiring, lifted out of server.js
 * so the monolith stays under its line ceiling. Nothing here is new behaviour -- the settings
 * client, the native base URL, the lazy instance getter, the `configureNativeLeadResources` call
 * and the shutdown order (with its two `[native-lead]` console.warn texts) are the exact bodies
 * server.js ran inline.
 *
 * Laziness is preserved EXACTLY: the settings client is still built on FIRST USE through the
 * getter `configureNativeLeadResources` is handed, never at install time, so a process that never
 * launches a native lead still never resolves the data directory or the inspector path. Every
 * collaborator require stays inline inside the function that needs it, at the same moment it was
 * required before.
 *
 * @param {object} deps
 * @param {object} deps.pool              the launch-plan pool the settings client borrows
 * @param {number|string} deps.proxyPort  the OAuth proxy port; the native listener is port + 1
 * @param {string} [deps.inspectorPath]   absolute path to lib/native-lead-settings-inspector.js
 * @returns {{ close: (reason?: string) => Promise<object> }}
 */
function installNativeLeadServerResources({ pool, proxyPort, inspectorPath } = {}) {
  // The ONE native settings client, built beside the pool, resolved LAZILY by
  // lead-route-launch.
  let _nativeLeadSettingsClient = null;
  const _nativeLeadEndpoint = () => require('../native-lead-endpoint').buildNativeLeadBaseUrl({ port: Number(proxyPort) + 1 });
  function _nativeLeadSettingsClientInstance() {
    if (!_nativeLeadSettingsClient) {
      const { createNativeLeadSettingsClient } = require('../native-lead-settings-client');
      _nativeLeadSettingsClient = createNativeLeadSettingsClient({ pool,
        dataDir: require('../data-dir').getDataDir(),
        inspectorPath: inspectorPath || require('node:path').join(__dirname, '..', 'native-lead-settings-inspector.js') });
    }
    return _nativeLeadSettingsClient;
  }
  require('./lead-route-launch').configureNativeLeadResources(() => ({
    settingsClient: _nativeLeadSettingsClientInstance(), getNativeBaseUrl: _nativeLeadEndpoint,
  }));

  return {
    /**
     * One cohesive helper owns the native shutdown order; the result
     * is returned SEPARATELY and never enters the DB-owner `workers` verdict.
     *
     * @param {string} [reason]
     * @returns {Promise<object>} exactly the value closeNativeLeadResources resolved to
     */
    async close(reason) {
      const shutdown = await require('./native-lead-lifetime').closeNativeLeadResources({
        settingsClient: _nativeLeadSettingsClient, launchPlanPool: pool, reason: reason || 'close',
        report: (event, entry) => console.warn(`[native-lead] ${event} during ${reason || 'close'}: ${JSON.stringify(entry).slice(0, 300)}`),
      });
      if (shutdown.report.unknown) console.warn(`[native-lead] shutdown retained ${shutdown.report.obligations} unresolved native obligation(s) during ${reason || 'close'}`);
      return shutdown;
    },
  };
}

/**
 * The lead-route exit wiring BOTH server.js exit handlers ran inline. The cleanup
 * FACTORY captures the exact owner + the TRUSTED host classification BEFORE the exit handler is
 * installed, so the handler can pass its FULL event through it later; the adopted path
 * requires the owner to come from the VALIDATED adoption result, because `onCurrent` assigns
 * `session._leadRouteTokenOwnership` only AFTER the handler is installed.
 *
 * @param {object} session  the session whose frozen exit-owner identity is captured
 * @returns {Readonly<object>} the exact object server.js used to build inline
 */
function captureExitLeadOwner(session) {
  const exitRecipe = session._modelExecutionRecipe || {};
  // The source boundary: the canonical SOURCE generation is read RAW from its own field only. A real
  // 0 stays 0; an absent/malformed value is UNKNOWN (null) and is never borrowed from the recipe or the
  // physical launch counter, and never Number()-coerced out of null/''/'9'.
  const generation = session._modelProcessGeneration;
  return Object.freeze({
    processGeneration: Number.isSafeInteger(generation) && generation >= 0 ? generation : null,
    harness: exitRecipe.harness,
    providerThreadId: exitRecipe.providerThreadId || session._claudeSessionId || session._providerResumeId || '',
  });
}

/**
 * The exit-handler cleanup factory: `null` for a worker, and for a non-worker the lifetime cleanup
 * the handler hands to runLeadRouteLifetimeCleanup. `hosted` stays a THUNK so the trusted-branch
 * classification is evaluated only on the non-worker branch, exactly as the inline ternary did.
 *
 * @param {object} deps
 * @param {object} deps.session                        the session deciding worker vs lead
 * @param {string} deps.sessionId                      the id the cleanup is bound to
 * @param {object|null} [deps.ownership]               the captured lead-route token ownership
 * @param {() => boolean} deps.hosted                  trusted host-branch classifier
 * @returns {object|null}
 */
function createLeadRouteCleanupForSession({ session, sessionId, ownership, hosted }) {
  if (session.agentRole === 'worker') return null;
  return require('./lead-route-launch').createLeadRouteLifetimeCleanup({ sessionId, ownership, hosted: hosted() === true });
}

module.exports = { installNativeLeadServerResources, captureExitLeadOwner, createLeadRouteCleanupForSession };
