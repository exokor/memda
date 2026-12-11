'use strict';

/**
 * Fixture-boundary color policy. Playwright forces
 * FORCE_COLOR=1 into every render worker (playwright/lib/runner/workerHost.js), while the shell
 * that starts the gate commonly exports NO_COLOR=1; _renderEnv forwards the worker env to the
 * isolated CTM server, and the server hands its own env to every PTY fixture child. A child that
 * inherits BOTH gets Node's "The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being
 * set." diagnostic written onto the terminal these scenarios assert against (measured: a
 * 165-166-byte third write after the fixture's own paint, on the generated codex
 * visual-stability runner and on the alt-screen claude fixture alike).
 *
 * It has to be fixed here, not inside a fixture: Node decides that warning in PRE-EXECUTION
 * (`internal/util/colors` runs `refresh()` while the built-in loads --
 * `prepareMainThreadExecution` -> `setupHttpProxy` -> `node:assert` -- before the script's first
 * statement), so a fixture-side `delete process.env.NO_COLOR` cannot remove it: an identical
 * runner/fixture with that preamble writes the same bytes. `internal/tty#getColorDepth` reaches
 * `warnOnDeactivatedColors` whenever FORCE_COLOR is defined, and that warns whenever NO_COLOR is
 * non-empty -- i.e. exactly the pair below -- and FORCE_COLOR already wins the color decision in
 * that case, so dropping the non-empty NO_COLOR leaves the child's color policy unchanged and
 * removes only the contradiction.
 *
 * That startup write happens only when the child's own env turns Node's env-proxy support on:
 * `setupHttpProxy` returns early unless `--use-env-proxy`/NODE_USE_ENV_PROXY is set AND one of
 * HTTP_PROXY/HTTPS_PROXY/http_proxy/https_proxy is present, and it is loading undici there that
 * pulls in `internal/util/colors`. A child env without them (a runner that strips proxy vars for
 * hermeticity, say) stays silent at startup and writes the diagnostic only when something asks for
 * the color depth -- both roads lead here, because the contradiction is in the env either way.
 *
 * Acts on the COPY _renderEnv builds: this process's own env is never mutated, a NO_COLOR without
 * FORCE_COLOR (or vice versa) is left exactly as inherited, and no warning is suppressed -- any
 * other Node warning still reaches the child's terminal.
 */
function _normalizeFixtureColorEnv(env) {
  if (!env || typeof env !== 'object') return env;
  const noColor = env.NO_COLOR;
  const forceColor = env.FORCE_COLOR;
  if (typeof noColor !== 'string' || noColor === '') return env;
  if (typeof forceColor !== 'string' || forceColor === '') return env;
  const normalized = { ...env };
  delete normalized.NO_COLOR;
  return normalized;
}

module.exports = { _normalizeFixtureColorEnv };
