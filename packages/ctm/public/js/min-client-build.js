(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CTMMinClientBuild = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // Pure decision
  // logic, kept separate from index.html's DOM/banner wiring so it's Node-testable in
  // isolation (see tests/min-client-build.test.js).
  //
  // Build ids are content hashes (lib/app-version-signature.js), not an ordered sequence --
  // there is no "newer than" comparison possible, only "the same build or not". So
  // "enforcement" here means strict inequality against the server's current (running) build,
  // not a numeric floor check despite the "min" in the flag's name (that name describes the
  // ROLLOUT intent -- "every connected client must be running at least this generation" --
  // not the comparison operator).

  // A client whose OWN loaded build differs from the server-declared minClientBuild is stale.
  // Unknown inputs (either side empty/not yet known) are never stale -- avoids a false-positive
  // reload loop before the client has even received its first real hello.
  function isClientBuildStale(loadedBuildId, minClientBuild) {
    const min = String(minClientBuild || '').trim();
    if (!min) return false; // enforcement not active (CTM_MIN_CLIENT_BUILD_ENFORCE off)
    const loaded = String(loadedBuildId || '').trim();
    if (!loaded) return false; // client hasn't established its own baseline yet
    return loaded !== min;
  }

  // Reload gating for the enforced idle-reload path: only proceed when the tab has been
  // genuinely idle for minIdleMs, has no in-flight image uploads (never interrupt an
  // upload), and isn't in a UI state the caller has already flagged unsafe (open modal,
  // screenshot editor, etc -- that check itself stays DOM-side, this function just consumes
  // the boolean).
  function shouldForceIdleReload(input) {
    input = input || {};
    if (input.unsafe) return false;
    const idleMs = Number(input.idleMs || 0);
    const minIdleMs = Number(input.minIdleMs || 0);
    const uploadsActive = Number(input.uploadsActive || 0);
    if (uploadsActive > 0) return false;
    return idleMs >= minIdleMs;
  }

  return { isClientBuildStale, shouldForceIdleReload };
});
