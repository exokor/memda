'use strict';

// The plugin-install surface the Setup ▸ Plugins tab talks to:
//
//   GET    /api/setup/plugins                  status + { installed, bootedAt, pendingRestart,
//                                              catalog? (only with ?catalog=1) }
//   POST   /api/setup/plugins/inspect  {spec}                 -> inspect(), minus the tarball path
//                                              (carries the declared install scripts as `scripts`,
//                                              and `bindingGyp`)
//   POST   /api/setup/plugins/install  {spec, acknowledgeRisk, allowScripts?} -> { entry, restartRequired: true }
//   POST   /api/setup/plugins/update   {name?, allowScripts?}  -> { updated, unchanged, failed, restartRequired }
//   POST   /api/setup/plugins/remove   {name}                  -> { entry, restartRequired: true }
//   POST   /api/setup/plugins/enabled  {name, enabled}         -> { name, enabled, restartRequired: true }
//   GET    /api/setup/plugins/settings?id=<id>                 -> { schema, values }   (a secret is { set })
//   PUT    /api/setup/plugins/settings {id, values}            -> { saved, restartRequired }
//
// The namespace is /api/setup/plugins/*, never /api/plugins/* — that one is the plugin-owned
// route namespace (lib/auth-rules.js pluginRouteAuthRule), so a plugin named `install` would collide
// with this surface. Every route below has its own explicit row in lib/auth-rules.js (the auth-row
// gate exists because the read routes once shipped with no row at all).
//
// NO install, check or state logic lives here. Every handler is a JSON envelope over
// packages/shared/plugin-install — the ONE engine, version-matched to the host that will load the plugin —
// with the same real dependencies the engine's own CLI wires (packages/shared/plugin-install/cli.js
// realDeps()): a spawnSync `run`/`runLive` for npm and tar, the real fs, this process's env and
// clock. The engine resolves the host config itself, from THIS process's env
// (packages/shared/plugin-host settings.pluginHome == the directory holding defaultConfigPath), so the files
// it edits are exactly the files the plugin host reads.
//
// Trust is explicit. An install needs `acknowledgeRisk: true` in the body; the route refuses
// `risk_not_acknowledged` otherwise, so no HTTP caller can install a plugin by omitting the field.
// Adds exactly ONE exception: a spec listed by a catalog the OPERATOR added to the host
// config (`origin: 'config'`, audience `owner` or `company`) is already one they chose to trust, so
// it installs without the prompt. Core's shipped public catalog never qualifies, and a spec no
// catalog lists is refused exactly as before — trust is never inferred from the caller's say-so.
// No response body ever carries a secret VALUE — settings are read through the engine, which
// reports a declared secret as `{ set: true|false }`, and nothing here re-reads a secret file.
// Activation is a restart, so every mutation answers `restartRequired` (settings writes are the
// documented exception: the host re-reads both files per call, so the engine reports `false`).
//
// MUTEX: one in-process mutex covers every mutating route (the five POSTs and the settings PUT) and
// is taken SYNCHRONOUSLY, at handler entry — before the body is read — so a second mutation in flight
// is answered 409 `plugin_busy` instead of interleaving two runs of npm against one plugins dir.
// `inspect` is included: it writes a staging directory under <pluginsDir>/.store named from the clock,
// so two overlapping previews could collide in the same millisecond.
//
// Error shape: 400 `{ code, message }` for every refusal — `risk_not_acknowledged`,
// `settings_invalid`, and the engine's/host's own codes (`plugin_not_found`, `plugin_not_installable`,
// `plugin_api_version_missing`, `plugin_cleanup_needed`, …) passed through verbatim — and 409
// `{ code: 'plugin_busy', message }` while another mutation runs. Field-level refusals use the small
// set below (`plugin_spec_missing`, `plugin_name_missing`, `plugin_id_missing`,
// `plugin_enabled_invalid`, `invalid_json`) so a caller can point at the field it has to fix.
//
// TESTS: tools/generate-route-golden.js requires every lib/api/*.js, so this module must have no
// import-time side effect; register() stays in lib/api/setup.js (one block, `...routes()`), and this
// module deliberately exports no `register`, so the route table has exactly one owner.

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const nodeFs = require('node:fs');
const engine = require('@memda/shared/plugin-install');
const pluginHost = require('@memda/shared/plugin-host');
const settingsStore = require('@memda/shared/plugin-host/settings');
const { resolveRepoRoot } = require('@memda/shared/repo-root');

// A settings write is a small JSON object; anything larger is a caller bug, not a configuration.
const BODY_LIMIT_BYTES = 64 * 1024;

let _deps = null;
// One mutex for every mutating route (see the header). Module-scoped on purpose: one CTM process,
// one plugins directory, one npm project.
let mutationInFlight = false;

/**
 * Optional injection — a test, or a future server/init call. Every field has a real default below,
 * so an unconfigured module (how the server runs it today: no server/init wiring was needed) behaves
 * exactly like the engine's own CLI.
 */
function configure(deps = {}) {
  _deps = deps;
  return module.exports;
}

/** The engine's `deps`, spelled as packages/shared/plugin-install/cli.js realDeps() spells them. */
function pluginDeps() {
  return {
    fs: nodeFs,
    env: process.env,
    cwd: process.cwd(),
    execPath: process.execPath,
    now: () => Date.now(),
    log: (message) => console.log(`[setup-plugins] ${message}`),
    warn: (message) => console.warn(`[setup-plugins] ${message}`),
    run: (cmd, args, opts = {}) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
      return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
    },
    runLive: (cmd, args, opts = {}) => {
      const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
      return { status: r.error ? 127 : r.status, error: r.error };
    },
    ...(_deps || {}),
  };
}

/**
 * The engine layout — `pluginsDir` is the directory holding the host config file, which is
 * the same directory `settings.pluginHome` resolves (MEMDA_PLUGINS_CONFIG's dirname, else `<home>/.memda`),
 * so the manifest, the config, the secrets file and npm's project all land where the host looks.
 * `source` is read only by the doctor's plugin probe.
 */
function pluginLayout(env) {
  const pluginsDir = settingsStore.pluginHome({ env, home: env && env.HOME });
  return { root: path.dirname(pluginsDir), pluginsDir, source: resolveRepoRoot(__dirname) };
}

function sendJson(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
  return true;
}

/** Every refusal is `{ code, message }`. */
function fail(res, status, code, message) {
  return sendJson(res, status, { code, message });
}

/** A refusal the engine threw: its own code when it has one (the engine's codes are passed through). */
function refuse(res, error, fallbackCode) {
  const code = (error && error.code) || fallbackCode;
  return fail(res, 400, code, (error && error.message) || String(error));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// The ONE spelling of an approved lifecycle-script identity — exactly
// `<name>@<version>`, scoped names included (`@scope/pkg@1.0.0`). The engine matches `allowScripts`
// entries by string equality against the identity `npm pack` resolved, so a value that is not this
// shape could never approve anything: it is a caller bug, refused as 400 rather than silently
// ignored. Absent/undefined is the DEFAULT `[]` — scripts off.
const SCRIPT_IDENTITY_RE = /^(?:@[^/@\s]+\/)?[^@/\s]+@[^@\s]+$/;

/**
 * The validated `allowScripts` list from a request body, or `null` once the 400 has been written (the
 * caller returns immediately, so a handler never installs on an unreadable field).
 */
function readAllowScripts(res, body) {
  if (body.allowScripts === undefined) return [];
  if (!Array.isArray(body.allowScripts)) {
    fail(res, 400, 'allow_scripts_invalid', 'allowScripts must be an array of "<name>@<version>" strings');
    return null;
  }
  for (const value of body.allowScripts) {
    if (typeof value !== 'string' || !SCRIPT_IDENTITY_RE.test(value)) {
      fail(res, 400, 'allow_scripts_invalid', `allowScripts entries must be "<name>@<version>" (got ${JSON.stringify(value)})`);
      return null;
    }
  }
  return body.allowScripts;
}

/** A bounded JSON body reader; `_deps.readJsonRequestBody` wins when a caller wired one. */
function readJsonRequestBody(req, limitBytes) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req, { limitBytes });
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error(`the request body is larger than ${limitBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new Error('the request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * The parsed body, or `null` once the 400 has been written — the caller returns immediately in that
 * case, so a handler never runs on an unreadable body.
 */
async function readBody(req, res) {
  try {
    return await readJsonRequestBody(req, BODY_LIMIT_BYTES);
  } catch (error) {
    fail(res, 400, 'invalid_json', (error && error.message) || 'the request body is not valid JSON');
    return null;
  }
}

/**
 * The mutex, taken synchronously (see the header): a second mutation in flight is 409 `plugin_busy`,
 * and the flag is released on every exit path.
 */
async function mutated(res, run) {
  if (mutationInFlight) {
    return fail(res, 409, 'plugin_busy', 'another plugin operation is already running; retry when it finishes');
  }
  mutationInFlight = true;
  try {
    return await run();
  } finally {
    mutationInFlight = false;
  }
}

/** "pending restart" is a manifest entry changed after this process loaded the plugins. */
function pendingRestart(entries, bootedAt) {
  const boot = bootedAt ? Date.parse(bootedAt) : NaN;
  if (!Number.isFinite(boot)) return false;
  return entries.some((entry) => {
    const changed = Date.parse((entry && (entry.changedAt || entry.at)) || '');
    return Number.isFinite(changed) && changed > boot;
  });
}

/**
 * The configured catalogs, exactly as the engine reads them (`{ entries, sources }`).
 * Core's own catalog ships empty (`packages/shared/plugin-install/catalog.json`, audience `public`); the host
 * config's `pluginCatalogs` adds local paths and https URLs. An engine too old to carry the verb (or a
 * caller with no catalog) answers an empty result rather than a 500 — the field is discovery and the
 * status view is what the tab needs.
 */
async function catalog(engineDeps, layout) {
  if (typeof engine.catalog !== 'function') return { entries: [], sources: [] };
  return await engine.catalog(engineDeps, { layout });
}

/**
 * The ONE way an install may skip the acknowledgement. A spec is trusted when it comes
 * from a catalog the operator added to the host config themselves (`origin: 'config'`) whose audience
 * is `owner` or `company` — i.e. a catalog they chose to point the machine at. Core's shipped
 * `public` catalog never qualifies, so a public/core entry (or no entry at all) still gets the prompt.
 */
async function trustedSpec(engineDeps, layout, spec) {
  const { entries } = await catalog(engineDeps, layout);
  return (entries || []).some((entry) => entry && entry.trusted === true && entry.spec === spec);
}

/** A plugin is named by its package name or by the spec its manifest recorded. */
function namesPlugin(entries, name) {
  return entries.some((entry) => entry && (entry.name === name || entry.spec === name));
}

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────

async function handlePluginsList(req, res, url) {
  const engineDeps = pluginDeps();
  const layout = pluginLayout(engineDeps.env);
  // The registry readers first: they are the calls that LAZY-LOAD the host (`ensureLoaded()`), so
  // reading `getStatus()` after them is what makes `bootedAt` non-null on the very first request of a
  // process instead of reporting a restart as "not pending" against a boot time that was never set.
  const authMethods = pluginHost.listAuthMethods().map(({ id, label, description, providers, keyless }) => ({ id, label, description, providers, keyless }));
  const toolRisk = pluginHost.listToolRiskOverrides();
  const status = pluginHost.getStatus();
  const installed = engine.listPlugins(layout, engineDeps.fs);
  const body = {
    ...status,
    authMethods,
    toolRisk,
    installed,
    pendingRestart: pendingRestart(installed, status.bootedAt),
  };
  // The catalog is opt-in, so the default response stays the status view the tab renders.
  if (url && url.searchParams.get('catalog') === '1') body.catalog = await catalog(engineDeps, layout);
  return sendJson(res, 200, body);
}

async function handlePluginsInspect(req, res) {
  return mutated(res, async () => {
    const body = await readBody(req, res);
    if (body === null) return undefined;
    if (!isNonEmptyString(body.spec)) return fail(res, 400, 'plugin_spec_missing', 'a plugin spec is required');
    const engineDeps = pluginDeps();
    const layout = pluginLayout(engineDeps.env);
    let info;
    try {
      info = engine.inspect(engineDeps, { spec: body.spec, layout });
    } catch (error) {
      return refuse(res, error, 'plugin_pack_failed');
    }
    // `inspect` keeps its pack directory on disk when it succeeded (the install path installs FROM
    // that tarball). A preview has no install behind it, so the staging directory goes with it.
    // Removed ASYNC (`fs.promises.rm`): a recursive `rmSync` here would block the CTM main thread on
    // every preview. The injected fs seam is honoured when it carries `promises.rm`; a caller that
    // wired only the synchronous surface (a test double) falls back to this process's real `node:fs`.
    const packDir = path.dirname(info.tarball);
    const injectedRm = engineDeps.fs && engineDeps.fs.promises && typeof engineDeps.fs.promises.rm === 'function'
      ? engineDeps.fs.promises.rm
      : null;
    if (injectedRm) await injectedRm.call(engineDeps.fs.promises, packDir, { recursive: true, force: true });
    else await nodeFs.promises.rm(packDir, { recursive: true, force: true });
    const preview = { ...info };
    delete preview.tarball;
    return sendJson(res, 200, preview);
  });
}

async function handlePluginsInstall(req, res) {
  return mutated(res, async () => {
    const body = await readBody(req, res);
    if (body === null) return undefined;
    if (!isNonEmptyString(body.spec)) return fail(res, 400, 'plugin_spec_missing', 'a plugin spec is required');
    // Lifecycle-script approval, by exact `<name>@<version>`; absent means scripts OFF.
    const allowScripts = readAllowScripts(res, body);
    if (allowScripts === null) return undefined;
    const engineDeps = pluginDeps();
    const layout = pluginLayout(engineDeps.env);
    // Trust is explicit. A plugin runs arbitrary code with the user's privileges, so an install
    // is refused unless the caller states the acknowledgement a UI collects behind its checkbox —
    // Adds exactly ONE exception: the spec is verbatim one the operator's OWN configured
    // catalog (`origin: 'config'`, audience owner/company) already vouches for. Core's shipped
    // public catalog never qualifies; a spec no catalog lists still needs the acknowledgement.
    if (body.acknowledgeRisk !== true && !(await trustedSpec(engineDeps, layout, body.spec))) {
      return fail(res, 400, 'risk_not_acknowledged', 'installing a plugin needs acknowledgeRisk: true (a plugin runs arbitrary code with your privileges)');
    }
    let results;
    try {
      results = engine.addPlugins(engineDeps, { layout, specs: [body.spec], allowScripts });
    } catch (error) {
      return refuse(res, error, 'plugin_install_failed');
    }
    const entry = Array.isArray(results) ? results[0] : null;
    if (!entry || entry.status !== 'installed') {
      // The engine records a refusal (compat code or `plugin_not_installable`) as a failed
      // entry rather than throwing, so it is reported here with the host's own code.
      return fail(res, 400, (entry && entry.code) || 'plugin_install_failed', (entry && entry.error) || 'the plugin could not be installed');
    }
    return sendJson(res, 200, { entry, restartRequired: true });
  });
}

async function handlePluginsUpdate(req, res) {
  return mutated(res, async () => {
    const body = await readBody(req, res);
    if (body === null) return undefined;
    // An update re-applies a manifest-recorded approval for the same identity; this is how a
    // caller approves a NEW identity (a version bump) — absent means "nothing new approved".
    const allowScripts = readAllowScripts(res, body);
    if (allowScripts === null) return undefined;
    const engineDeps = pluginDeps();
    const layout = pluginLayout(engineDeps.env);
    const before = engine.listPlugins(layout, engineDeps.fs);
    // The engine's update verb re-packs EVERY recorded plugin (there is no per-name npm update);
    // a named caller that names nothing recorded is refused rather than silently updating the fleet.
    if (isNonEmptyString(body.name) && !namesPlugin(before, body.name)) {
      return fail(res, 400, 'plugin_not_found', `no plugin "${body.name}" is recorded`);
    }
    let summary;
    try {
      summary = engine.updateSummary(engine.updatePlugins(engineDeps, { layout, allowScripts }), before);
    } catch (error) {
      return refuse(res, error, 'plugin_update_failed');
    }
    return sendJson(res, 200, { ...summary, restartRequired: true });
  });
}

async function handlePluginsRemove(req, res) {
  return mutated(res, async () => {
    const body = await readBody(req, res);
    if (body === null) return undefined;
    if (!isNonEmptyString(body.name)) return fail(res, 400, 'plugin_name_missing', 'the name of the plugin to remove is required');
    const engineDeps = pluginDeps();
    const layout = pluginLayout(engineDeps.env);
    let entry;
    try {
      entry = engine.removePlugin(engineDeps, { layout, target: body.name });
    } catch (error) {
      return refuse(res, error, 'plugin_remove_failed');
    }
    return sendJson(res, 200, { entry, restartRequired: true });
  });
}

async function handlePluginsEnabled(req, res) {
  return mutated(res, async () => {
    const body = await readBody(req, res);
    if (body === null) return undefined;
    if (!isNonEmptyString(body.name)) return fail(res, 400, 'plugin_name_missing', 'the package name (or declared id) of the plugin is required');
    // A boolean, not a truthy value: `enabled: "false"` must not read as "enable".
    if (typeof body.enabled !== 'boolean') return fail(res, 400, 'plugin_enabled_invalid', 'enabled must be true or false');
    const engineDeps = pluginDeps();
    const layout = pluginLayout(engineDeps.env);
    let result;
    try {
      result = engine.setEnabled(engineDeps, { layout, name: body.name, enabled: body.enabled });
    } catch (error) {
      return refuse(res, error, 'plugin_not_found');
    }
    return sendJson(res, 200, result);
  });
}

async function handlePluginsSettingsGet(req, res, url) {
  const id = url && url.searchParams ? url.searchParams.get('id') : null;
  if (!isNonEmptyString(id)) return fail(res, 400, 'plugin_id_missing', 'the ?id= of the plugin whose settings you want is required');
  const engineDeps = pluginDeps();
  const layout = pluginLayout(engineDeps.env);
  let settings;
  try {
    settings = engine.getSettings(engineDeps, { layout, id });
  } catch (error) {
    return refuse(res, error, 'plugin_not_found');
  }
  return sendJson(res, 200, settings);
}

async function handlePluginsSettingsPut(req, res) {
  return mutated(res, async () => {
    const body = await readBody(req, res);
    if (body === null) return undefined;
    if (!isNonEmptyString(body.id)) return fail(res, 400, 'plugin_id_missing', 'the id of the plugin whose settings you are writing is required');
    if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values)) {
      return fail(res, 400, 'settings_invalid', 'values must be an object of setting keys');
    }
    const engineDeps = pluginDeps();
    const layout = pluginLayout(engineDeps.env);
    let result;
    try {
      result = engine.setSettings(engineDeps, { layout, id: body.id, values: body.values });
    } catch (error) {
      return refuse(res, error, 'settings_invalid');
    }
    return sendJson(res, 200, result);
  });
}

/** The route table lib/api/setup.js registers in ONE block. */
function routes() {
  return [
    { method: 'GET', path: '/api/setup/plugins', handler: handlePluginsList },
    { method: 'POST', path: '/api/setup/plugins/inspect', handler: handlePluginsInspect },
    { method: 'POST', path: '/api/setup/plugins/install', handler: handlePluginsInstall },
    { method: 'POST', path: '/api/setup/plugins/update', handler: handlePluginsUpdate },
    { method: 'POST', path: '/api/setup/plugins/remove', handler: handlePluginsRemove },
    { method: 'POST', path: '/api/setup/plugins/enabled', handler: handlePluginsEnabled },
    { method: 'GET', path: '/api/setup/plugins/settings', handler: handlePluginsSettingsGet },
    { method: 'PUT', path: '/api/setup/plugins/settings', handler: handlePluginsSettingsPut },
  ];
}

module.exports = {
  configure,
  routes,
  // Exported for the route tests and for a future server/init wiring; the router only needs `routes`.
  handlePluginsList,
  handlePluginsInspect,
  handlePluginsInstall,
  handlePluginsUpdate,
  handlePluginsRemove,
  handlePluginsEnabled,
  handlePluginsSettingsGet,
  handlePluginsSettingsPut,
  // Plugin parity (server/init/09.js) installs through the same engine deps and layout.
  pluginDeps,
  pluginLayout,
};
