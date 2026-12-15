'use strict';

// The launchd job-control primitive every create-memda path that stops or starts a launchd job
// shares.
//
// EVERY effect is injected (`exec`, `fs`, `now`, `sleep`), so no test ever spawns a real `launchctl`
// and this module never reads `process.platform`. `exec(file, args)` returns `{ status, stdout,
// stderr }` -- `deps.run`, or `makeServiceExec`'s guarded exec -- and every call checks `status`.
//
// The service spec `svc` is the launchctl target `gui/<uid>/<label>` (`launchctl print svc`,
// `launchctl bootout svc`); `domain` is `gui/<uid>` (`launchctl bootstrap domain plist`). Build both
// from `launchdDomain(uid)` so the spelling lives in one place.
//
// Facts this rests on: `launchctl print` exits non-zero for a service that is not loaded;
// `bootstrap` of an already-loaded service fails `5: Input/output error`; `bootout` returns before the
// job has finished exiting, and `ExitTimeOut 60` bounds how long launchd waits -- hence the 65 s
// settle bound.

const path = require('node:path');

// The ONE launchctl literal in this module (platform-seam pattern 12 counts occurrences).
const LAUNCHCTL = 'launchctl';
// 60 s ExitTimeOut plus 5 s of slack, so a still-loaded job is not mistaken for a slow one.
const DEFAULT_BOUND_MS = 65_000;
const DEFAULT_INTERVAL_MS = 250;

// launchd's own "there is no such job" answers.
const GONE_TEXT = /No such process|Could not find service/;

/** True when a `print` result means "that job is not loaded": any non-zero exit (launchd exits
 *  non-zero for a service it does not have -- 113 is its usual one), launchd's own not-found text, or
 *  no result at all. This is rehears.js's own reading of the same command (`status === 0` is "running"). */
function isNotLoaded(result) {
  if (!result || typeof result !== 'object') return true;
  if (typeof result.status === 'number' && result.status !== 0) return true;
  return GONE_TEXT.test(`${result.stderr || ''}${result.stdout || ''}`);
}

/** True when a `bootout` result means the job was ALREADY gone: launchd's not-found text, or
 *  status 3 or 113. Any other non-zero status is a real bootout failure, which the caller rethrows. */
function isAlreadyGone(result) {
  if (!result || typeof result !== 'object') return true;
  if (result.status === 3 || result.status === 113) return true;
  return GONE_TEXT.test(`${result.stderr || ''}${result.stdout || ''}`);
}

/** `gui/<uid>`, the launchd domain a per-user job lives in. */
/** True when launchd has the job `svc` loaded right now (`launchctl print svc` succeeds). */
function isLoaded({ exec, svc }) {
  return !isNotLoaded(exec(LAUNCHCTL, ['print', svc]));
}

function launchdDomain(uid) {
  return `gui/${uid}`;
}

/**
 * Acquire the respawn hold on a brand's CTM sentinel, so CTM's own SIGTERM recovery helper
 * (packages/ctm/lib/launchd-recovery.js) aborts instead of bootstrapping the job again. The path is
 * `serviceUnit.sentinelPath(home, brand)` -- never spelled here.
 *
 * A pre-existing sentinel is NEVER rewritten or removed: `preexisting` records that, and `release()`
 * then leaves it alone. `release()` never throws and is idempotent.
 *
 * @returns {{ held: boolean, preexisting: boolean, path: string, release: () => void }}
 */
function holdServiceRespawn({ home, brand, fs = require('node:fs') }) {
  const serviceUnit = require('./service-unit');
  const file = serviceUnit.sentinelPath(home, brand);
  const preexisting = fs.existsSync(file);
  if (!preexisting) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '', { mode: 0o600 });
    if (typeof fs.chmodSync === 'function') fs.chmodSync(file, 0o600);
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (preexisting) return; // a sentinel we did not create is not ours to remove
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // expected: release() never throws -- a hold that cannot be dropped must not mask the real failure
    }
  };
  return { held: true, preexisting, path: file, release };
}

/**
 * Poll `launchctl print svc` every `intervalMs` until it answers "that job is gone" (a non-zero
 * exit), for at most `boundMs`. Throws `launchd job <svc> still loaded after <boundMs> ms` when the
 * bound is exceeded.
 */
async function waitLaunchdJobGone({ exec, svc, now, sleep, boundMs = DEFAULT_BOUND_MS, intervalMs = DEFAULT_INTERVAL_MS }) {
  const deadline = now() + boundMs;
  for (;;) {
    if (isNotLoaded(exec(LAUNCHCTL, ['print', svc]))) return;
    if (now() >= deadline) throw new Error(`launchd job ${svc} still loaded after ${boundMs} ms`);
    await sleep(intervalMs);
  }
}

/**
 * Boot the job out, then settle until `print` says it is gone. A `bootout` that answers "No such
 * process" / "Could not find service" / status 3 / 113 was already gone, which is not an error.
 *
 * @returns {{ wasLoaded: boolean }}
 */
async function bootoutAndSettle({ exec, svc, now, sleep, boundMs = DEFAULT_BOUND_MS, intervalMs = DEFAULT_INTERVAL_MS }) {
  const wasLoaded = !isNotLoaded(exec(LAUNCHCTL, ['print', svc]));
  const result = exec(LAUNCHCTL, ['bootout', svc]);
  if (result && typeof result.status === 'number' && result.status !== 0 && !isAlreadyGone(result)) {
    throw new Error(`launchctl bootout failed: ${String(result.stderr || '').trim()}`);
  }
  await waitLaunchdJobGone({ exec, svc, now, sleep, boundMs, intervalMs });
  return { wasLoaded };
}

/**
 * The converging start. `print` -> if loaded, `bootoutAndSettle` -> `bootstrap domain plist`. A
 * non-zero `bootstrap` throws `launchctl bootstrap failed: <stderr trimmed>`. No `kickstart -k`
 * fallback.
 */
async function startConverged({ exec, domain, svc, plist, now, sleep, boundMs = DEFAULT_BOUND_MS, intervalMs = DEFAULT_INTERVAL_MS }) {
  if (!isNotLoaded(exec(LAUNCHCTL, ['print', svc]))) {
    await bootoutAndSettle({ exec, svc, now, sleep, boundMs, intervalMs });
  }
  const result = exec(LAUNCHCTL, ['bootstrap', domain, plist]);
  if (!result || result.status !== 0) {
    throw new Error(`launchctl bootstrap failed: ${String((result && result.stderr) || '').trim()}`);
  }
}

module.exports = {
  DEFAULT_BOUND_MS,
  DEFAULT_INTERVAL_MS,
  isNotLoaded,
  isAlreadyGone,
  isLoaded,
  launchdDomain,
  holdServiceRespawn,
  waitLaunchdJobGone,
  bootoutAndSettle,
  startConverged,
};
