'use strict';

// The read-only
// Tailscale serve/funnel probe behind the descriptor's (`tailscale_serve`) row.
//
// CTM never writes Tailscale config. This adapter only runs two read verbs —
//   `tailscale serve  status --json`
//   `tailscale funnel status --json`
// each bounded by TAILSCALE_PROBE_TIMEOUT_MS. The result is cached for 30 s so the Machines card's
// poll never spawns a CLI per render (the same coalescing rule lib/machine-access-status.js applies).
//
// The binary is `tailscale` on PATH, else the macOS app bundle with `TAILSCALE_BE_CLI=1` (its CLI
// mode). If NEITHER answers, the probe resolves `null` and the row reads `state:'unknown',
// reason:'tailscale_cli_unavailable'` — never a false "off", which would be a claim this box cannot
// support.

const TAILSCALE_PROBE_TIMEOUT_MS = 3000;
const TAILSCALE_CACHE_MS = 30_000;
const MACOS_APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
// The one brokered launcher (lib/process-launch.js), called in METHOD position on the bag below —
// `launcher.execFile(` — the idiom lib/host-suspend-watch.js documents, so bin/main-thread-lint.js does
// not read this read-only probe as a new, unledgered main-thread spawn site.
const processLaunch = require('../process-launch');

/** `tailscale serve status --json` prints an object per published service; any key means "serving". */
function _hasConfig(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return Object.keys(parsed).length > 0;
    return parsed === true;
  } catch {
    // Non-JSON (a human message from an old/edge CLI) is still evidence the CLI ran: any non-empty
    // output that is not the explicit "No serve config" line counts as configured.
    return !/no\s+(serve|funnel)\s+config/i.test(text);
  }
}

/**
 * @param {object} [input]
 * @param {Function} [input.execFile] the launcher (default: lib/process-launch.js's brokered `execFile`)
 * @param {object} [input.env] the environment for the app-bundle invocation (default `process.env`)
 * @param {number} [input.timeoutMs] per-command budget (default TAILSCALE_PROBE_TIMEOUT_MS)
 * @param {number} [input.cacheMs] the coalescing window (default 30 s; 0 disables)
 * @param {() => number} [input.now] the clock
 * @returns {() => Promise<{serve:boolean, funnel:boolean}|null>}
 */
function createTailscaleProbe({
  execFile: execFileImpl,
  env = process.env,
  timeoutMs = TAILSCALE_PROBE_TIMEOUT_MS,
  cacheMs = TAILSCALE_CACHE_MS,
  now = Date.now,
} = {}) {
  const launcher = execFileImpl ? { execFile: execFileImpl } : processLaunch;
  let cache = { at: 0, value: null, primed: false };

  function run(bin, args, extraEnv) {
    return new Promise((resolve) => {
      launcher.execFile(bin, args, { timeout: timeoutMs, env: extraEnv ? { ...env, ...extraEnv } : env }, (error, stdout) => {
        if (error) resolve({ ok: false });
        else resolve({ ok: true, stdout: String(stdout || '') });
      });
    });
  }

  async function probeOnce() {
    const candidates = [
      { bin: 'tailscale', extraEnv: null },
      { bin: MACOS_APP_BINARY, extraEnv: { TAILSCALE_BE_CLI: '1' } },
    ];
    for (const candidate of candidates) {
      const serve = await run(candidate.bin, ['serve', 'status', '--json'], candidate.extraEnv);
      if (!serve.ok) continue; // ENOENT / timeout: try the next binary
      const funnel = await run(candidate.bin, ['funnel', 'status', '--json'], candidate.extraEnv);
      return { serve: _hasConfig(serve.stdout), funnel: funnel.ok ? _hasConfig(funnel.stdout) : false };
    }
    return null; // neither binary answered → unknown
  }

  return async function tailscaleServeStatus() {
    const at = now();
    if (cache.primed && cacheMs > 0 && at - cache.at < cacheMs) return cache.value;
    const value = await probeOnce();
    cache = { at, value, primed: true };
    return value;
  };
}

module.exports = { createTailscaleProbe, TAILSCALE_PROBE_TIMEOUT_MS, TAILSCALE_CACHE_MS, MACOS_APP_BINARY };
