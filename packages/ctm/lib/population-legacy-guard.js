'use strict';

// The ONE guard that refuses the OLD untyped bulk sync endpoints on a
// machine whose owner has configured a population.
//
// WHY. A configured fleet is served by the bounded native/history protocol (lib/population-data.js,
// lib/population-history.js) with per-target admission, a round budget and a byte target. The legacy
// `/api/sync/outbox|apply|resync|outbox/ack` full-copy loop knows none of that — on a configured node
// it would duplicate the same rows and pull a standby's feed back through the old path. So the four
// handlers refuse FIRST, before a single body byte is buffered, before any owner op runs, before a
// session file is touched and before the legacy high-water mark is read.
//
// IT READS THE CACHE, NOT THE STORE. Every decision comes from lib/population-configuration.js's
// in-process cache: no SQL, no actor, no URL, no table name, no proxy/raw DB handle, no IO. The
// cached value is only trusted when the cache itself says an ACTUAL owner read completed
// (`configurationStateKnown()`), so an unreadable or never-attempted read is NEVER read as
// "the owner says there is no assignment":
//
//   * known + configured + a valid assignment  -> 409 `population_protocol_required`
//   * known + configured false + null assignment -> the genuine legacy node: ALLOWED (no body written)
//   * not known / read threw / malformed        -> 503 `population_setup_required`
//
// NO FLAG, NO ESCAPE HATCH. There is deliberately no env var or header that re-enables the old
// full-copy loop on a configured node: the only honest answer to a configured box is `protocol
// required`. An owner who genuinely wants the legacy loop removes the configuration.

const POPULATION_PROTOCOL_REQUIRED = 'population_protocol_required';
const POPULATION_SETUP_REQUIRED = 'population_setup_required';

/**
 * Build one guard over an EXPLICIT configuration facade (tests inject an unknown/malformed one); the
 * production default is lib/population-configuration.js's process cache, resolved LAZILY so this
 * module can be required before the boot ladder configures it.
 */
function createPopulationLegacyGuard(options = {}) {
  const configured = options && typeof options === 'object' && options.configuration ? options.configuration : null;
  const requireConfig = () => {
    if (configured) return configured;
    try { return require('./population-configuration'); } catch { return null; }
  };

  function _refuse(res, sendJson, status, error) {
    const payload = { ok: false, error };
    if (typeof sendJson === 'function') sendJson(res, status, payload);
    else {
      const body = JSON.stringify(payload);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
      res.end(body);
    }
    return true;
  }

  /**
   * TRUE when this request was refused (the caller must stop), FALSE when the legacy path may run.
   * Reading the cache can never throw the request away as anything but `population_setup_required`.
   */
  function refuseLegacySync(req, res, sendJson) {
    let known = false;
    let view = null;
    try {
      const configuration = requireConfig();
      if (!configuration || typeof configuration.configurationStateKnown !== 'function'
        || typeof configuration.currentPopulationConfiguration !== 'function') {
        return _refuse(res, sendJson, 503, POPULATION_SETUP_REQUIRED);
      }
      known = configuration.configurationStateKnown() === true;
      view = configuration.currentPopulationConfiguration();
    } catch {
      // An unreadable cache is "we could not ask" — never a licence to run the legacy loop.
      return _refuse(res, sendJson, 503, POPULATION_SETUP_REQUIRED);
    }
    if (!known) return _refuse(res, sendJson, 503, POPULATION_SETUP_REQUIRED);
    if (view && typeof view === 'object' && view.configured === true) {
      // Configured is configured: a valid assignment OR a malformed configured view both mean the old
      // loop must not run. A configured view without its assignment cannot be verified, so it is
      // reported as setup-required rather than as a protocol refusal the owner cannot act on.
      const assignment = view.assignment;
      if (assignment && typeof assignment === 'object' && !Array.isArray(assignment)) {
        return _refuse(res, sendJson, 409, POPULATION_PROTOCOL_REQUIRED);
      }
      return _refuse(res, sendJson, 503, POPULATION_SETUP_REQUIRED);
    }
    if (view && typeof view === 'object' && view.configured === false && view.assignment === null) {
      return false; // the owner ACTUALLY said "no assignment": the legacy node is served as before
    }
    // A reply we cannot read as either state proves nothing.
    return _refuse(res, sendJson, 503, POPULATION_SETUP_REQUIRED);
  }

  return { refuseLegacySync };
}

// The process-wide singleton the four legacy handlers call: no per-request construction, no state of
// its own — the configuration cache is the only thing it reads.
const _singleton = createPopulationLegacyGuard();

module.exports = {
  createPopulationLegacyGuard,
  refuseLegacySync: (req, res, sendJson) => _singleton.refuseLegacySync(req, res, sendJson),
  POPULATION_PROTOCOL_REQUIRED,
  POPULATION_SETUP_REQUIRED,
};
