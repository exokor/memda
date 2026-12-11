'use strict';

// Discovery is CATALOG FILES, not a registry service, not `npm search`
// and not a signature: a catalog is a small JSON document that names plugins and the audience
// they are for.
//
//   { "schema": 1, "name": "acme", "audience": "company",
//     "plugins": [ { "id": "dev-env", "name": "@acme/dev-env", "title": "Dev environment",
//                    "description": "…", "spec": "git+https://example.com/plugins.git#dev-env-v0.1.0",
//                    "homepage": "https://…", "apiVersion": 1 } ] }
//
// `audience` is one of public|company|owner (the vocabulary routing.json already uses). Core
// ships one catalog (`packages/shared/plugin-install/catalog.json`, audience `public`, and it ships EMPTY —
// public plugins appear as they are promoted); the host config the plugin host reads — the file
// `defaultConfigPath({env, home})` resolves, the SAME one `add`/`remove`/`enable`/`disable` write — may
// add more with `pluginCatalogs: ["<absolute local path>" | "https://…"]`.
//
// A catalog is UNTRUSTED INPUT — a URL belongs to someone else and a file may be hand-edited — so
// this module NEVER throws. A source that cannot be read, parsed, validated or fetched
// becomes a warn ROW on that source (`{ source, origin, ok: false, level: 'warn', code, message }`)
// and every other source's entries are still returned: a dead URL must not empty the tab.
//
// The one network call happens HERE, only when `catalog()` is called — never at require()/boot — so
// the Plugins tab and `plugin catalog` are the only things that ever fetch one, with a bounded
// 10 s timeout (`deps.catalogTimeoutMs` overrides it for tests).
//
// Trust is a property of the SOURCE, not of an entry: only a catalog the operator added
// themselves in the host config (`origin: 'config'`) and meant for owner/company use may install
// without the risk prompt. Core's own public catalog never skips it.

const nodeFs = require('node:fs');
const path = require('node:path');
// The host's own config-path rule, required through the host's PUBLIC module — the same one
// index.js's `hostConfigPath(deps)` calls, so the catalogs are read from the file the host reads
// (`MEMDA_PLUGINS_CONFIG` when set, else `<home>/.memda/config.json`). Required directly (not through
// index.js) because index.js lazily requires THIS file: the dependency stays one-way.
const pluginHost = require('../plugin-host');

const SCHEMA = 1;
// Order matters: this is the order the CLI groups by (owner first — the narrowest audience).
const AUDIENCES = ['owner', 'company', 'public'];
const DEFAULT_TIMEOUT_MS = 10000;
// Core's own catalog, beside this module. Always read, always first, always `origin: 'core'`.
const CORE_CATALOG = path.join(__dirname, 'catalog.json');

function warnRow(source, origin, code, message) {
  return { source, origin, ok: false, level: 'warn', code, message };
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Validation: schema 1, a known audience, and a `plugins` array. A catalog that fails any of
// these is unusable as a whole (`catalog_invalid`) — there is no safe half of it.
function validateCatalog(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { message: 'the catalog is not a JSON object' };
  if (data.schema !== SCHEMA) return { message: `the catalog schema must be ${SCHEMA} (got ${JSON.stringify(data.schema)})` };
  if (!AUDIENCES.includes(data.audience)) return { message: `the catalog audience must be one of ${AUDIENCES.join(', ')} (got ${JSON.stringify(data.audience)})` };
  if (!Array.isArray(data.plugins)) return { message: 'the catalog needs a `plugins` array' };
  return null;
}

// An entry is usable only if the three fields an install needs are present: `id`, `name` and
// `spec`. A bad entry is DROPPED, not fatal — the rest of the catalog still lists.
function usableEntries(plugins) {
  const kept = [];
  let skipped = 0;
  for (const entry of plugins) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !nonEmpty(entry.id) || !nonEmpty(entry.name) || !nonEmpty(entry.spec)) {
      skipped += 1;
      continue;
    }
    kept.push(entry);
  }
  return { kept, skipped };
}

// The source's display name: the catalog's own `name`, falling back to the file/URL basename so a
// hand-written catalog that forgot one still produces a nameable row.
function sourceName(data, source) {
  if (nonEmpty(data && data.name)) return data.name.trim();
  const base = path.basename(String(source).split('?')[0]);
  return base || String(source);
}

/** Parse and validate one catalog document. Returns `{ ok: true, name, audience, entries, skipped }` or `{ row }`. */
function parseCatalog(source, origin, text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { row: warnRow(source, origin, 'catalog_invalid', `${source} is not valid JSON`) };
  }
  const problem = validateCatalog(data);
  if (problem) return { row: warnRow(source, origin, 'catalog_invalid', `${source}: ${problem.message}`) };
  const { kept, skipped } = usableEntries(data.plugins);
  return { ok: true, name: sourceName(data, source), audience: data.audience, entries: kept, skipped };
}

// A local catalog must be an ABSOLUTE path: a relative one resolves against whatever cwd a
// service happens to have, which is not a catalog the operator meant.
function readLocal(fs, file, origin) {
  if (!nonEmpty(file)) return { row: warnRow(String(file), origin, 'catalog_invalid', 'a catalog path must be a non-empty absolute path') };
  if (!path.isAbsolute(file)) return { row: warnRow(file, origin, 'catalog_invalid', `${file} is not an absolute path; a local catalog path must be absolute`) };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { row: warnRow(file, origin, 'catalog_unreadable', `could not read ${file} (${(e && e.code) || (e && e.message) || e})`) };
  }
  return parseCatalog(file, origin, text);
}

// One bounded fetch. `deps.fetch` wins when a caller wired one (the tab's server does not need to);
// otherwise the global `fetch` Node has had since 18. `AbortController` bounds it, and an abort is
// reported as `catalog_timeout` distinct from a network failure (`catalog_fetch_failed`).
async function fetchCatalog(deps, url, origin) {
  const fetchFn = typeof deps.fetch === 'function' ? deps.fetch : (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return { row: warnRow(url, origin, 'catalog_fetch_failed', 'this runtime has no fetch, so a remote catalog cannot be read') };
  const timeoutMs = Number(deps.catalogTimeoutMs) > 0 ? Number(deps.catalogTimeoutMs) : DEFAULT_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    /* deadline-exempt: one bounded per-request abort (10 s, or deps.catalogTimeoutMs) for a single catalog fetch, cleared as soon as it settles; not a recovery/activation deadline */
    if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetchFn(url, controller ? { signal: controller.signal } : {});
    if (!response || response.ok === false) {
      const status = response && response.status !== undefined ? `HTTP ${response.status}` : 'no response';
      return { row: warnRow(url, origin, 'catalog_fetch_failed', `${url} answered ${status}`) };
    }
    const text = typeof response.text === 'function' ? await response.text() : String(response.body === undefined ? '' : response.body);
    return parseCatalog(url, origin, text);
  } catch (e) {
    if (controller && controller.signal.aborted) {
      return { row: warnRow(url, origin, 'catalog_timeout', `${url} did not answer within ${timeoutMs} ms`) };
    }
    return { row: warnRow(url, origin, 'catalog_fetch_failed', `${url} could not be fetched (${(e && e.message) || e})`) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The host config's `pluginCatalogs`, read from the ONE file the host itself reads —
// `defaultConfigPath({env, home})`, the same path index.js's `hostConfigPath(deps)` resolves. A
// missing file configures none; an unreadable or malformed one is a warn ROW (the operator's
// catalogs are silently missing otherwise) and never a throw.
function configuredCatalogs(deps, fs) {
  const file = pluginHost.defaultConfigPath({ env: deps.env || process.env, home: deps.home });
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { list: [] };
    return { list: [], row: warnRow(file, 'config', 'catalog_unreadable', `could not read ${file} (${(e && e.code) || e})`) };
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return { list: [], row: warnRow(file, 'config', 'catalog_invalid', `${file} is not valid JSON, so it configures no catalogs`) };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { list: [] };
  return { list: Array.isArray(config.pluginCatalogs) ? config.pluginCatalogs : [] };
}

// Which catalog entries are ALREADY installed, from the manifest the engine owns. The
// engine passes its own manifest reader in (`options.listInstalled`, wired by index.js), so there is
// one reader of the manifest and this module never requires index.js (no require cycle).
function installedNames(layout, fs, listInstalled) {
  if (!layout || typeof listInstalled !== 'function') return new Set();
  let entries;
  try {
    entries = listInstalled(layout, fs);
  } catch {
    /* expected: a manifest we cannot read names nothing installed; the catalog still lists */
    return new Set();
  }
  return new Set((entries || []).filter((e) => e && e.status === 'installed' && nonEmpty(e.name)).map((e) => e.name));
}

/**
 * Every configured catalog, merged. NEVER throws.
 *
 * Returns `{ entries, sources }`:
 *   * `sources` — the core catalog first (`origin: 'core'`), then each `pluginCatalogs` item in
 *     order (`origin: 'config'`). A readable row is `{ source, origin, name, audience, ok: true,
 *     count }` (plus `skipped`/`shadowed` when either happened); an unusable one is
 *     `{ source, origin, ok: false, level: 'warn', code, message }`.
 *   * `entries` — every usable entry, first-source-wins on a duplicate `name`, each carrying
 *     `{ ...entry, catalog, source, audience, origin, installed, trusted }`.
 */
async function catalog(deps = {}, options = {}) {
  const { layout, listInstalled } = options || {};
  const fs = deps.fs || nodeFs;
  const sources = [];
  const entries = [];
  const installed = installedNames(layout, fs, listInstalled);
  const seen = new Set();

  const add = (read, origin, source) => {
    if (!read || read.row) {
      sources.push(read && read.row ? read.row : warnRow(source, origin, 'catalog_invalid', `${source} could not be read`));
      return;
    }
    const row = { source, origin, name: read.name, audience: read.audience, ok: true, count: 0 };
    let shadowed = 0;
    for (const entry of read.entries) {
      // A name two catalogs both list is listed once — the first
      // source wins and the later one records what it shadowed.
      if (seen.has(entry.name)) {
        shadowed += 1;
        continue;
      }
      seen.add(entry.name);
      entries.push({
        ...entry,
        catalog: read.name,
        source,
        audience: read.audience,
        origin,
        installed: installed.has(entry.name),
        // Only a catalog the operator added themselves, for owner/company use, may install
        // without the risk prompt. Core/public entries always ask.
        trusted: origin === 'config' && (read.audience === 'owner' || read.audience === 'company'),
      });
      row.count += 1;
    }
    if (read.skipped) row.skipped = read.skipped;
    if (shadowed) row.shadowed = shadowed;
    sources.push(row);
  };

  add(readLocal(fs, CORE_CATALOG, 'core'), 'core', CORE_CATALOG);

  const configured = configuredCatalogs(deps, fs);
  if (configured.row) sources.push(configured.row);
  for (const item of configured.list) {
    const source = typeof item === 'string' ? item.trim() : '';
    if (!source) {
      sources.push(warnRow(String(item), 'config', 'catalog_invalid', 'a plugins.pluginCatalogs entry must be a non-empty absolute path or https:// URL'));
      continue;
    }
    // A catalog is fetched over https only. Plain http:// is refused rather than silently
    // fetched, because the entries decide which code the user installs.
    if (/^http:\/\//i.test(source)) {
      sources.push(warnRow(source, 'config', 'catalog_insecure', `${source} is not https, so it was not fetched`));
      continue;
    }
    if (/^https:\/\//i.test(source)) {
      add(await fetchCatalog(deps, source, 'config'), 'config', source);
      continue;
    }
    add(readLocal(fs, source, 'config'), 'config', source);
  }

  return { entries, sources };
}

module.exports = { catalog, AUDIENCES, CORE_CATALOG };
