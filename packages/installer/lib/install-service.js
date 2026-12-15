'use strict';

// `create-memda service` for an installer-made install, and `start` / `stop` once that service exists.
//
// lib/service-unit.js renders a service for a CHECKOUT and relies on the checkout's own .env. An
// install keeps its settings elsewhere: the data dir, ports, plugin list and install root are the env
// lib/service.js buildServiceEnv gives `npm start`. Two things follow:
//   * the service definition must carry that env (installServiceEnv), or CTM boots against the default
//     data dir with no plugins;
//   * while launchd runs CTM (KeepAlive, plus CTM's own recovery helper in packages/ctm/lib/launchd-recovery.js,
//     which re-bootstraps a booted-out job unless the no-respawn sentinel exists), `stop` must take the job
//     down, not signal a process launchd brings back, and `start` must load the job rather than spawn a
//     second CTM. installedJobFor finds the job, stopInstalledJob / startInstalledJob drive it.

const nodeFs = require('node:fs');
const path = require('node:path');
const { InstallError, resolveLayout, readMarker, adoptMarkerDataDir } = require('./layout');
const { buildServiceEnv, probe, waitFor } = require('./service');
const { instancePorts } = require('./doctor');
const launchd = require('./launchd-job-control');
const serviceUnit = require('./service-unit');

// Keys the service definition already sets itself (the plist: PATH, HOME, CTM_PORT, CTM_MANAGED_BY_LAUNCHD;
// the systemd unit: CTM_PORT), so the install env never renders them a second time.
const DEFINITION_OWNED_KEYS = Object.freeze(['PATH', 'HOME', 'CTM_PORT', 'CTM_MANAGED_BY_LAUNCHD']);

// The install whose source/ is `checkout`, or null for any other checkout. An install is recognised
// only by its own marker beside source/, written by this installer with status `installed`.
function installForCheckout(checkout, { home, fs = nodeFs } = {}) {
  const resolved = path.resolve(checkout);
  if (path.basename(resolved) !== 'source') return null;
  let layout = resolveLayout({ flags: { dir: path.dirname(resolved) }, env: {}, home, cwd: path.dirname(resolved) });
  const marker = readMarker(layout, fs);
  if (!marker) return null;
  if (marker.status !== 'installed') throw new InstallError(`${layout.marker} records an unfinished install (status ${marker.status}); finish or repeat \`create-memda install\` first`);
  layout = adoptMarkerDataDir(layout, fs);
  return { layout, marker };
}

// The install's env for its service definition: exactly what `start` gives `npm start`, minus the
// inherited environment (only the install's own, non-secret values: paths, ports, the plugin list) and
// minus the keys the definition renders itself.
function installServiceEnv(layout, port) {
  const env = buildServiceEnv({}, layout, port, null);
  for (const key of DEFINITION_OWNED_KEYS) delete env[key];
  return env;
}

// The launchd job `create-memda service` installed for THIS install, or null. Read from the service
// kit's manifest; only a manifest whose checkout is this install's source/ counts. darwin only: the
// recovery helper that fights a plain stop is launchd's.
function installedJobFor(deps, layout) {
  if ((deps.platform || process.platform) !== 'darwin') return null;
  const fs = deps.fs || nodeFs;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(serviceUnit.manifestPath(layout.home), 'utf8'));
  } catch {
    return null; // expected: no service was installed (or its manifest is unreadable)
  }
  if (!manifest || !manifest.checkout || !manifest.serviceName || !manifest.plist) return null;
  if (path.resolve(manifest.checkout) !== path.resolve(layout.source)) return null;
  const uid = typeof deps.uid === 'number' ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : 0);
  const domain = launchd.launchdDomain(uid);
  return {
    label: manifest.serviceName,
    plist: manifest.plist,
    sentinel: manifest.sentinel || serviceUnit.sentinelPath(layout.home),
    domain,
    svc: `${domain}/${manifest.serviceName}`,
  };
}

function jobLoaded(deps, job) {
  return launchd.isLoaded({ exec: deps.run, svc: job.svc });
}

async function portsFree(deps, port) {
  for (const p of instancePorts(port)) if (!(await deps.isPortFree(p))) return false;
  return true;
}

// Stop a service-managed install and keep it stopped: the sentinel first (so CTM's recovery helper does
// not bring the job back while it drains), then bootout, then wait until every instance port is free --
// bootout returns before the daemon has finished shutting down.
async function stopInstalledJob(deps, layout, marker, job, { timeoutSeconds = 60 } = {}) {
  const fs = deps.fs || nodeFs;
  const wasLoaded = jobLoaded(deps, job);
  fs.mkdirSync(path.dirname(job.sentinel), { recursive: true });
  fs.writeFileSync(job.sentinel, `stopped by create-memda stop at ${new Date(deps.now()).toISOString()}\n`);
  if (wasLoaded) await launchd.bootoutAndSettle({ exec: deps.run, svc: job.svc, now: deps.now, sleep: deps.sleep });
  const free = await waitFor(deps, () => portsFree(deps, marker.port), timeoutSeconds * 1000, 250);
  if (!free) throw new InstallError(`the service ${job.label} was booted out, but ports ${instancePorts(marker.port).join(', ')} are still in use after ${timeoutSeconds}s; see ${serviceUnit.logDir(layout.home)}`);
  return { stopped: wasLoaded, service: job.label };
}

// Start a service-managed install: clear the stop sentinel, load the job, and wait for both health
// endpoints exactly as `startService` does.
async function startInstalledJob(deps, layout, marker, job, { waitSeconds = 120, noWait = false } = {}) {
  const fs = deps.fs || nodeFs;
  const port = marker.port;
  const healthy = async () => (await probe(deps, port, '/livez')) === 200 && (await probe(deps, port + 1, '/healthz')) === 200;
  if (jobLoaded(deps, job) && await healthy()) return { alreadyRunning: true, service: job.label, port };
  fs.rmSync(job.sentinel, { force: true });
  await launchd.startConverged({ exec: deps.run, domain: job.domain, svc: job.svc, plist: job.plist, now: deps.now, sleep: deps.sleep });
  if (noWait) return { started: true, service: job.label, port };
  if (!(await waitFor(deps, healthy, waitSeconds * 1000))) {
    throw new InstallError(`the service ${job.label} did not answer /livez and /healthz within ${waitSeconds}s; see ${serviceUnit.logDir(layout.home)}`);
  }
  return { started: true, service: job.label, port };
}

module.exports = {
  DEFINITION_OWNED_KEYS, installForCheckout, installServiceEnv, installedJobFor, jobLoaded, stopInstalledJob, startInstalledJob,
};
