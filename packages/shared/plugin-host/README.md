# Plugin host

A small, synchronous plugin host shared by CTM and Memda. It lets
an organisation add environment-specific behaviour (credential discovery, managed MCP
servers, extra tools, network policy, ...) without patching core. With no plugins
configured every registry is empty and core behaves exactly as shipped.

## Enabling a plugin

List plugins in `~/.memda/config.json` (paths are resolved relative to that file, `~` is
expanded; bare names are resolved as npm packages):

```json
{ "plugins": ["~/src/my-memda-plugin", "@acme/memda-plugin"] }
```

or set `MEMDA_PLUGINS` (comma- or colon-separated). Other knobs:

| Env var | Effect |
|---|---|
| `MEMDA_PLUGINS` | Extra plugin specs, appended after the config file's list. |
| `MEMDA_PLUGINS_CONFIG` | Read the `plugins` list from this file instead of `~/.memda/config.json`. |
| `MEMDA_PLUGINS_PATH` | Extra directories (`:`-separated) searched for bare package names, as `<dir>/node_modules/<name>`. Searched after the config file's directory and before the cwd and repo root. Unset means the old behaviour. |
| `MEMDA_NO_PLUGINS=1` | Load nothing (useful for bisecting a plugin problem). |

Installed through `create-memda --plugin <spec>`, plugins live in `<install>/plugins/node_modules`
(outside `source/`, so `update` never wipes them). The installer writes their package names to
`<install>/plugins/config.json` and starts the services with `MEMDA_PLUGINS_CONFIG=<install>/plugins/config.json`
and `MEMDA_PLUGINS_PATH=<install>/plugins`. Users of `~/.memda/config.json` need neither variable.

`~` means `os.homedir()`, so the hermetic test runners (which fake `$HOME`) never pick up
a developer's real plugins.

Check what loaded: `node packages/shared/plugin-host/cli.js status`, Memda's
`GET /api/memda/plugins/diagnostics`, or CTM's `GET /api/setup/plugins` (and
`GET /api/setup/detected-credentials` for masked detector results).

## In-tree plugins

A plugin that ships inside this repository lives at `plugins/<name>/` with a `package.json`
that declares the manifest key `"memda": { "plugin": true, "apiVersion": 1 }`. In-tree
plugins are discovered from `<repoRoot>/plugins/*/package.json` (sorted by directory name)
after the config and `MEMDA_PLUGINS` sources, and are deduplicated against them by resolved
path, so a plugin named in both places loads once. The plugin entry is its directory, so
`main` selects the entry file. A missing `plugins/` directory contributes nothing, which is
exactly the open-source tree; `MEMDA_NO_PLUGINS=1` disables this source along with every other.

In-tree plugins are ordinary plugins: each ships its own README, and its own `package.json` names
the entry core loads. Nothing beyond discovery is special to core.

## Load order and precedence

Sources load in this fixed order, and a plugin's place in it decides who wins a clash:

1. **`devOverrides`** in the host config (see below) — source `dev`.
2. **The config file's `plugins` list**, in written order — source `config`.
3. **`MEMDA_PLUGINS`** — source `env`.
4. **In-tree `plugins/<name>/`** — source `in-tree`.

The first plugin with a given **id** wins; a later one with the same id is **skipped, not
failed** — it is never activated, gets no registry entries, and is reported once with an
`info` diagnostic `plugin_shadowed` (`{ id, winner: { path, source }, loser: { path, source } }`).
The id is read from `package.json` (`memda.id`, else the package name) *before* the module is
required, so a shadowed plugin's code never runs. `getStatus().plugins[*].source` says which
source won; a `dev` row also carries `sha` and `dirty` (from `git -C <dir> rev-parse HEAD` /
`status --porcelain`, both `null` when git cannot answer).

## Dev overrides

The same config file that holds `plugins` may hold `devOverrides`, mapping a plugin id to the
absolute directory of a checkout:

```json
{ "plugins": ["@acme/memda-plugin"], "devOverrides": { "acme": "/Users/me/src/acme-plugin" } }
```

Each override loads **first** (source `dev`), so the installed or config copy of the same id is
shadowed and reported as such. An override dir that does not exist produces a `warn`
(`plugin_dev_override_missing`) and the installed copy loads normally. A successful override
logs one `info` diagnostic `plugin_dev_override` with `{ id, dir, sha, dirty, pinned }`; `pinned`
is the installed copy's `{ version, integrity }` from `memda-plugins.json` (or `null`).

`create-memda plugin link <dir>` / `plugin unlink <id>` write and remove this key for you — the
host only reads it.

## Diagnostics

Every diagnostic is `{ level, message, timestamp, ...extra }`; `code` is in `extra`, and
`getDiagnostics()` returns the newest-first list (its `getStatus().diagnostics` copy included).
None of them stops core: a plugin problem degrades that plugin, never the process. The plugin
lifecycle codes:

| Code | Level | Meaning |
|---|---|---|
| `plugin_shadowed` | info | A second plugin with an active id was skipped; `winner`/`loser` name both paths and sources. |
| `plugin_dev_override` | info | A `devOverrides` entry loaded; carries `dir`, `sha`, `dirty`, `pinned`. |
| `plugin_dev_override_missing` | warn | A `devOverrides` entry points at a missing directory; the installed copy (if any) is used. |
| `plugin_expected_absent` | warn | A config/env-listed plugin could not be resolved; `id` and `expectedBy` (the config file, or `MEMDA_PLUGINS`) name what expected it. |
| `config_brand_mismatch` | warn | The config the host reads is absent but a legacy-brand sibling file exists; `found`/`read` name both. Only reported at the default config location — an explicit path has no brand sibling. |
| `plugin_registry_conflict` | error | A plugin tried to register a key another plugin already owns; `kind`, `key`, `winner`, `loser`. The loser is rolled back whole and the first plugin keeps what it registered. |

## The registries, read-only

`registrySnapshot()` returns `{ <kind>: [{ key, pluginId }] }` over **every** registry the host
owns (maps and lists), as fresh read-only copies — the same inventory the `plugin_registry_conflict`
diagnostic is computed against. Use it to assert that a rolled-back plugin left nothing behind.

## CLI

```
node packages/shared/plugin-host/cli.js status [--expect id,id] [--json]
node packages/shared/plugin-host/cli.js config-path
node packages/shared/plugin-host/cli.js dev-allowlist
```

`status` prints the `loadPlugins()` JSON and exits 0. With `--expect a,b` it exits **3** when a
named plugin is not `active`, listing the missing ids on stderr — a caller can poll it after a
restart instead of parsing the JSON. `config-path` prints the one config file the host reads
(`defaultConfigPath()`), without loading anything. `dev-allowlist` prints the comma-separated dev
egress hosts (empty line when there are none) and always exits 0.

## Writing a plugin

```js
module.exports = {
  id: 'acme',
  apiVersion: 1,
  activate(api) {
    api.network.addRestrictedHosts(['secret.acme.internal']);
    api.tools.register({ name: 'acme_lookup', description: '...', input_schema: { type: 'object', properties: {} }, handler: async (input) => '...' });
  },
};
```

### API version

The host implements `API_VERSION` (currently 1) and accepts every version in
`SUPPORTED_API_VERSIONS` (currently `[1]`; both are exported, and `getStatus()` reports
`supportedApiVersions`). A plugin declares its version as the module export `apiVersion`, as
`package.json` `"memda": { "apiVersion": 1 }`, or both; when both are present they must agree.
A plugin whose version is not supported is not loaded and gets a diagnostic that says whether it is
too old (update the plugin) or too new (update Memda / CTM, `create-memda update`).

`activate(api)` must be synchronous. If it throws, everything it registered is rolled
back, the failure is recorded in the diagnostics, and core keeps running. Plugins should
only depend on this API (plus their own code), never on core internals.

### Before-edit hooks (`memda.hooks.preToolUse`)

A plugin may contribute one **before-edit** decision point through its `package.json`, with
no code run at load time:

```json
{ "memda": { "plugin": true, "apiVersion": 1,
  "hooks": { "preToolUse": { "module": "./hooks/pre-tool-use.js", "matcher": "Write|Edit" } } } }
```

`module` is a path inside the plugin directory (a path that escapes it is skipped with a
`plugin_hook_invalid` diagnostic) and `matcher` is the provider's tool-name pattern. This is
**data core interprets with its own code**: `listHookContributions({ event, env, home, configPath, repoRoot })`
reads every configured plugin's declaration statically — the same spec resolution and id
computation `loadPlugins()` uses, but it never requires the plugin's main module — and
returns `{ pluginId, dir, module, matcher }[]` in load order (deduplicated by path; a
malformed declaration is skipped with a diagnostic rather than throwing). The host feature
`hooks.pre-tool-use-v1` names it, and `getStatus().features` reports it. The contributed
module exports `decide(payload, ctx)` returning `{ decision: 'deny', reason }` or `null`; a
non-object / no-opinion / throwing / async return means "no opinion", and the first `deny` in
load order wins.

## API (version 1)

| Call | Effect in core |
|---|---|
| `api.product.toolName(suffix)` / `api.product.homeDir()` | Frozen, read-only host identity: prefixes a suffix matching `/^[a-z][a-z0-9_]{0,60}$/` with the product tool prefix (invalid suffixes throw), or returns `path.join(os.homedir(), PRODUCT_HOME_DIR_NAME)` without creating it. |
| `api.credentials.registerDetector({ id, label, provider = 'anthropic', authMethod, gateway, injectEnv = true, detect({ env, home }) })` | `detect` returns `{ baseUrl, headers, headersRaw?, authMethod?, source }` or `null`. Detected Anthropic-compatible gateways are injected into the process env at boot when no real key / custom headers are set (`ANTHROPIC_CUSTOM_HEADERS[_B64]`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`), offered by CTM's key detection, listed in the "Detected credentials" UI, and importable as a gateway via `POST /api/models/gateways/import/:detectorId` when `gateway: 'portkey'`. |
| `api.auth.registerMethod({ id, label, description, providers = ['anthropic'], keyless = true, usesDetectedEnv = true })` | Adds an `auth_method` value accepted alongside the built-ins (`api_key`, `claude_cli`, `oauth_proxy`, `codex_cli`, `gemini_cli`). Stored rows with an unregistered value are still read; they just cannot be newly selected. |
| `api.mcp.registerManagedServer({ name, serverClass: 'shared' \| 'per-session', censusPattern })` | Adds a stdio MCP server the gateway migration may manage, and a process-census matcher. |
| `api.network.addRestrictedHosts([host])` | Hosts the restricted-host redaction sweep removes from memory text. |
| `api.network.addDevAllowlist([host])` | Hosts appended to the dev launcher's `--live-network` egress allowlist. A restricted host can never be allowlisted. |
| `api.tools.register({ name, description, input_schema, handler(input, ctx), mcp? })` | Adds a Memda chat tool, listed and dispatched like a built-in local tool. `ctx.mcp.listServers()` / `ctx.mcp.callTool(server, tool, args)` reach the user's configured MCP servers. The optional `mcp: { expose: boolean, annotation: 'read_only' \| 'idempotent_write' }` marks the tool for MCP exposure (`annotation` is required when `expose` is true); absent means chat-only, as before. The exposed subset is read by `listMcpTools()` — consumed by Memda. |
| `api.prompts.addContextFragment(text)` | Appends a line to Memda's tool-reference prompt block. |
| `api.skills.addDir(dir)` | Adds a directory of skills (`<dir>/<skill>/SKILL.md`) loaded with bundled-skill trust. |
| `api.skills.addMcpSuggestion({ serverPattern, name, description })` | Suggests a skill when a matching MCP server is configured (`{server}` in the description is replaced by its name). |
| `api.approvals.setToolRisk(pattern, 'low' \| 'medium' \| 'high')` | Overrides the permissions UI risk level for tool names matching `pattern` (`*` wildcard). |
| `api.cliWrappers.addDenyPattern({ pathContains?, siblingFile?, reason })` | Marks a `gws` binary on `PATH` as a wrapper (not the real CLI) for the Google Workspace router. |
| `api.cliWrappers.addHelperProfile({ dirPattern, projectIdPattern?, label? })` | Declares a Google Workspace helper-bundle convention: `$HOME` directories whose name matches `dirPattern` (RegExp, required) are scanned as helper profiles, and an OAuth projectId matching `projectIdPattern` counts as managed. Read by `listHelperProfilePatterns()`; core scans nothing it was not told about. |
| `api.config.get()` | Read-only, deep-frozen view of `pluginConfig[api.id]` in the config file (`MEMDA_PLUGINS_CONFIG` or `~/.memda/config.json`), re-read on every call so edits apply at the next tick; `{}` when the file, key or entry is missing or unparsable. Also exposed as `getPluginConfig(id)`. |
| `api.storage.dataDir()` | Absolute `<MEMDA_DATA_DIR or ~/.memda/data>/plugins/<api.id>`, created with mode `0700`. Throws unless `api.id` matches `/^[a-z0-9-]{1,40}$/`. Also exposed as `pluginDataDir(id)`. |
| `api.jobs.register({ name, intervalMs, networkClass = 'external', timeoutMs = 600000, run(ctx) })` | Registers a background job (key `plugin:<api.id>:<name>`, `intervalMs` ≥ 60000, `networkClass` ∈ `local`\|`llm`\|`external`) read by `listJobs()` — consumed by Memda. |
| `api.search.registerProvider({ id, label, memoryTypes = [], search })` | Registers a memory-search provider (`id` names the result source tag) read by `listSearchProviders()` — consumed by Memda. |
| `api.routing.addRule({ name, patterns, tools = [] })` | Adds a query-routing rule (`patterns` are `RegExp`s matched against the lower-cased query; `tools` are appended to the plan on a match) read by `listRouteRules()` — consumed by Memda. |
| `api.remote.registerOp({ name, kind = 'read', owner, handler })` | Registers a read/write op callable on the owner machine (key `<api.id>:<name>`) read by `getRemoteOp(pluginId, name)` — consumed by Memda. |
| `api.remote.call(name, args, { deadlineMs = 8000 })` | Runs one of THIS plugin's registered ops wherever it is reachable: core resolves the op's owner, runs it locally when this machine owns it, else forwards to the owner machine under `deadlineMs`. Always resolves — never throws — with `{ ok: true, result }` or `{ ok: false, code, detail? }` (`remote_unavailable` when no host caller is installed in this process, `remote_failed` for a broken caller, `unknown_op`, `timeout`, `not_owner`, `owner_unreachable`). The plugin never learns whether the op ran locally. Installed by core via `setRemoteCaller(fn)`; `resetPluginHost()` clears it. |

Registry queries load plugins lazily, so CLIs and workers see the same registries as
the daemons. `api.id`, `api.host` (`'ctm'`, `'memda'`, `'cli'`) and `api.log.{info,warn,error}` are
also provided.

## Plugin extension points

Five additive namespaces. Everything a plugin registers here is **data that core interprets with its
own code** — a plugin never hands core a trust policy to widen, and core (not the plugin) decides
what a record means.

| Call | Effect in core |
|---|---|
| `api.ingress.registerListener({ id, socketPath(ctx), fsPolicy, trust, markerHeader, onAttach })` | One extra Unix-socket listener (CTM). `socketPath({ dataDir })` must resolve inside `dataDir`; `''` disables the listener. `fsPolicy` is fixed at `{ dirMode: 0o700, socketMode: 0o600, ownerOnly: true }` and `trust` at `{ clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true }` plus your own `host()` — v1 admits exactly one value per rule, so a plugin can supply the trusted Host and nothing else. (`trust.stepUpRequired` stays part of the fixed v1 shape for API compatibility, but CTM no longer enforces a passkey step-up on plugin ingress.) Every accepted socket is marked `socket[Symbol.for('ctm.ingress.plugin')] = { pluginId, listenerId }`, which is what makes a request remote everywhere (`isLoopbackRequest()` is false for it). `onAttach({ dataDir })` may return `{ stop() }`, called on close. |
| `api.network.addManagedTunnelSuffix('.zone.tld', { label, defaultOrigin })` | Adds a Host suffix to the managed-https-tunnel families in `lib/transport-security.js`. Lower-cased; must match `^\.[a-z0-9-]+(\.[a-z0-9-]+)+$`. The optional `label` is the **product transport name** a caller may show for hosts under this suffix (default: your plugin id); it must match `^[a-z][a-z0-9-]{0,30}$` and is read back through `managedTunnelProviderFor(hostname)` (`lib/canonical-origin.js` labels a canonical origin with it). The optional `defaultOrigin` is the `https://host[:port]` origin core falls back to for this transport when the box has nothing configured (default: none) — a bare origin only (`http://`, a path, credentials or query throws), stored in normalized `new URL().origin` spelling and read back through `defaultManagedTunnelOrigin()`. **Core ships no default relay**: a core build with no plugin that declares one reports relay `configured:false` and stores `''`, and the first registered entry with a `defaultOrigin` supplies it (`lib/remote-relay-store.js` reads it at call time and seeds an empty `ctm_remote_instances` row with it). |
| `api.http.registerRoutes({ host, access, cors, routes })` | Mounts HTTP routes at `/api/plugins/<pluginId><path>`. `host` is `'ctm'` \| `'agent'`; `access` is `'local-only'` \| `'authenticated'` \| `'public-cors'`, and **`public-cors` is allowed only on host `agent`**. `cors = { origins: [...] }` is allowed only with `access: 'public-cors'`, and each origin must be a bare `http(s)` origin. `routes` is a non-empty array of `{ method: 'GET' \| 'POST' \| 'PUT' \| 'PATCH' \| 'DELETE', path, handler(req, res, ctx) }`; paths are literal (`..`, `?`, `#` and whitespace are rejected) and a duplicate `(host, method, mountPath)` throws. `ctx = { dataDir, logger, json, url }`: `logger` prefixes every line with `[plugin:<id>]`, and `json(res, status, body)` writes a JSON response. CTM dispatches through `lib/api-router.js dispatchPluginRoute`, Memda through `http/plugin-routes.js`; both enforce `access` before calling the handler. |
| `api.access.registerMethod({ id, label, order, status(ctx), actions })` | A declarative Access-page row. Core renders the row itself and calls `status({ dataDir })`, which returns **data**: `{ state: 'not_enrolled' \| 'enrolled' \| 'error', ... }`. `actions` are declarative descriptors `{ id, route: 'POST /path', label, fields, visibleWhen }` — `route` is rewritten to `/api/plugins/<pluginId><path>`, `visibleWhen` (when given) must be one of the `state` values, so a row can show or hide its own actions from its status. No plugin client JS. |
| `api.health.registerProbe({ id, run(ctx) })` | A health probe merged into `lib/connection-health.js`'s record union, between the `microsoft` and `tailscale` built-ins. `run({ dataDir, now, deps })` returns a record: one that already carries its own string `method` is used as is, any other object is named after the probe `id`, and a throw (or a non-object) degrades to `{ state: 'error', detail }` — a probe can never reject the health call. A record may also carry its own `tunnel_block` (object \| null); the first registered probe record that has one feeds the payload's top-level `tunnel_block` (unless the Dev Tunnels edge block already owns that card). Core still makes every ordering / recommendation / pairability decision. |

`id` for listeners, access methods and probes must match `^[a-z0-9-]{1,40}$` and is unique per
plugin.

## Harness extension points

Three additive calls under `api.harness`. A plugin supplies **data**; core owns the decision. Every
call validates at registration — a bad host, name, source, id, value list or command throws — and
`resetPluginHost()` clears all three registries.

| Call | Effect in core |
|---|---|
| `api.harness.addExpectedPlugin({ host, marketplace: { name, source }, plugin, enabled = true })` | Declares a marketplace plugin the pool is expected to keep installed. `host` is `'claude'` \| `'codex'`; `plugin` and `marketplace.name` must match `/^[a-z0-9][a-z0-9._-]{0,80}$/`; `source` is a non-empty string carrying no URL userinfo. Read in load order by `listHarnessPlugins()` as `[{ host, marketplace: { name, source }, plugin, enabled, pluginId }]`. |
| `api.harness.registerBackendSelector({ id, label, values, apply(value, ctx) })` | Registers a pool-selectable backend switch, keyed `<pluginId>.<id>` (`id` matches `/^[a-z0-9_]{1,60}$/`; `values` is a non-empty array of strings). `apply(value, ctx)` returns `{ status: 'applied' \| 'not_installed' \| 'error', detail? }` (a promise is awaited). Read by `listBackendSelectors()` as `[{ key, label, values, pluginId }]`; run by `applyBackendSelections(map, { now })`, which calls `apply` once per registered key whose value is in `values` and never rejects — an unknown key or an unlisted value is skipped, and a throw or a bad return becomes `{ status: 'error', detail }`. |
| `api.harness.registerReadinessProbe({ id, label, command, args = [], exitMap?, timeoutMs = 20000 })` | Declares a CLI readiness probe, keyed `<pluginId>.<id>`. `command` is a bare binary name (`/^[A-Za-z0-9._-]+$/`) or an absolute path, and registration REFUSES (a `TypeError` with `code: 'harness_probe_login_refused'`) any command or argument that names a login / logout / sign-in action — a probe observes readiness, it never signs anything in. `exitMap` (default `{ 0: 'authenticated', 1: 'not_authenticated', 3: 'unverified' }`) maps exit codes to states; any other exit is `'error'`. Read by `listReadinessProbes()`. |

`runHarnessReadiness({ spawn?, env?, now? })` spawns each probe with stdin closed
(`stdio: ['ignore', 'pipe', 'pipe']`) and an env that suppresses a browser (`BROWSER=/usr/bin/false`,
`CI=1`, `NO_BROWSER=1`); a missing binary reads `not_installed`, a probe past `timeoutMs` is killed
and reads `error`/`timeout`, and the child's stdout/stderr are never stored, logged or returned — a
record is only `{ key, label, state, reason, checkedAt }`, with `reason` from a fixed vocabulary
(`exit_<n>`, `timeout`, `enoent`, `spawn_error`). `getHarnessReadiness({ maxAgeMs = 600000 })` returns
the last result immediately and starts at most one background refresh when it is older than `maxAgeMs`.

## Instance / ingress control / public URLs / origin ownership additions

Five additive contracts. Core
(never a plugin callback) owns the behaviour behind them, and a build with no plugin registers
nothing, so core stays inert.

| Call | Effect in core |
|---|---|
| `memda.requiredFeatures` (package.json) / `requiredFeatures` (module export) | The host features a plugin needs before it may activate; when both are present they must agree, exactly like `apiVersion`. A name this host does not implement refuses the plugin with the machine-readable code `plugin_feature_unsupported` (on the plugin record's `code` and the diagnostic), and nothing it registered survives. The host's set is `getStatus().features`. |
| `memda.hooks` (package.json) | The plugin's static **before-edit** contributions, `{ preToolUse: { module, matcher } }` (see "Before-edit hooks" above). A malformed shape refuses the plugin with `plugin_hook_invalid`; core reads it without requiring the plugin's main module. A plugin that wants it should also declare `requiredFeatures: ["hooks.pre-tool-use-v1"]`. |
| `api.instance.read()` | Frozen `{ instanceId, dataDir, hostname, outboundOnly }` for THIS instance — the CTM instance's own data directory, never Memda's global plugin storage path. |
| `api.ingress.setEnabled(listenerId, enabled)` | `Promise<{enabled, closedConnections}>`. `false` closes admission first (new connections are refused, never marked) and then destroys only the sockets bearing this plugin/listener mark; `true` re-opens admission. A listener that is not this plugin's own is refused with `plugin_listener_unknown`, so a plugin can never control — or widen the trust of — another listener. |
| `api.network.registerPublicUrlProvider(id, provider)` | Adds this machine's public https URL(s) under a name keyed by plugin + id; core applies its existing `normalizePublicUrl`. Withdrawing the plugin withdraws only its own provider. `provider()` returns a string or an array of strings. |
| `api.network.allowOrigin(origin)` / `api.network.releaseOrigin(origin)` | `Promise<void>`. Bare `https://host[:port]` only (no credentials, path, query or fragment; invalid input rejects with `plugin_origin_invalid`), and ownership is recorded by plugin id: release drops exactly this plugin's ownership, so an operator-declared or other-plugin origin survives. |
| `api.access.registerMethod({ …, snapshot })` | The optional async `snapshot(ctx)` producer (`ctx = { dataDir, now }`) alongside the existing `status`. Its output is never spread: `projectSafeAccessSnapshot()` (in `packages/shared/plugin-host/access-contracts.js`, the one owner of the access-row contracts) copies only the whitelisted `SafeAccessSnapshot` fields — `schema, pluginId, instanceId, availability, enabled, enrolled, connector, reason, origin, providerOrigin, service, checkedAt, certificateNotAfter, revision, quota` — reads data properties only (a hostile getter is never evaluated), bounds strings to 200 characters, keeps only a bare PUBLIC `https` origin (loopback/RFC1918/CGNAT/link-local/ULA are dropped) and degrades unknown enum values to `unknown`. `revision` is a non-negative integer or `null`; `null` means the row may be read but never mutated. Read one through `readAccessMethodSnapshot(pluginId, id, ctx)`. |

Action descriptors gain four additive fields: `body` (a frozen object of JSON scalar constants,
default `{}`), `requiresRevision` (boolean, default `false`), `visibleIf`
(`{ field: 'enabled', equals: boolean }`, default `null`; exactly those two keys — a predicate or
any other key is refused at registration) and `previewRoute` (`'POST /invite-preview'`, default
`null`). A `body` key that collides with an editable field, or either key claiming `revision` while
`requiresRevision` is set, fails the registration instead of silently letting one layer win.

**`previewRoute` (feature `access-action-preview-v1`)** is the two-click seam for an action whose
effect should be shown before it happens. It uses the action route's own grammar and is normalised to
`preview: { method, path }` on the plugin's OWN mount: a scheme/authority (an external URL) and a
path naming another plugin's `/api/plugins/<other>/…` mount are both refused at registration, so a
descriptor can never make a page post somewhere else. Declaring the preview before mounting its route
is legal (a plugin's activation order is its own); `resolveAccessPreviewRoute(pluginId, methodId)`
reports `{ method, path, registered }` so a reader renders the control only for `registered: true`.
The client sends the constants + editable fields there on the FIRST explicit click (a read: no
revision, never the mutation), renders the returned `{ ok, summary, details:[{label,value}] }` as
text (max 8 rows, bounded strings, never markup), and sends the real body — with the current integer
revision — only on the SECOND. Editing any input drops the preview and its confirmation.

**Host adapters.** The behaviours above come from adapters core installs through
`setHostAdapters({ instance, ingress, network })` BEFORE `loadPlugins()` — a plugin never supplies
one. A feature whose adapter is missing is NOT advertised: `getStatus().features` (and therefore the
`requiredFeatures` gate) reports `instance-v1`, `ingress-control-v1`, `public-urls-v1` and
`origin-ownership-v1` only while the adapter they name is installed.

```js
setHostAdapters({
  instance: { read() -> { instanceId, dataDir, hostname, outboundOnly } },
  ingress:  { setEnabled(pluginId, listenerId, enabled) -> Promise<{ enabled, closedConnections }> },
  network:  { registerPublicUrlProvider(pluginId, id, fn), unregisterPublicUrlProvider(pluginId, id),
              allowOrigin(pluginId, origin), releaseOrigin(pluginId, origin) },
});
```

CTM installs these in `packages/ctm/server/init/01.js` through
`packages/ctm/lib/plugin-host-runtime.js#install()`, whose implementations are
`lib/plugin-network.js` (`createAdapter({ dataDir, serverConfig })`: a durable owner ledger at
`<ctmDataDir>/plugin-origins.json`, 0600, written before the change takes effect, plus the
public-URL provider bridge) and `lib/plugin-ingress.js` (`ingressControlAdapter`, the admission /
marked-socket control). `api.instance.read()` is boot-primed only: before the boot mint completes it
throws the named code `instance_identity_not_ready` rather than deriving an id. Adapters survive
`resetPluginHost()` (they are the process's own identity, not plugin state); `clearHostAdapters()`
is the test seam.

**Readers.** Core calls only these, never the registries: `listIngressListeners()`,
`listManagedTunnelSuffixes()` (the suffix strings), `managedTunnelProviderFor(hostname)` (the
declared label for a host under a registered suffix — the longest matching suffix wins — or `''`),
`defaultManagedTunnelOrigin()` (the `defaultOrigin` of the first registered suffix that declares
one, registration order, or `''` when nothing does),
`listHttpRoutes(host)`, `matchHttpRoute(host, method, pathname)`
(exact match; the pathname is trailing-slash-normalized), `listAccessMethods()` (sorted by `order`,
then `id`), `listHealthProbes()` and `listHookContributions({ event, env, home, configPath, repoRoot })`
(the static `memda.hooks.preToolUse` declarations above; `validateHooksManifest(hooks)` is the pure
shape check the manifest reader runs, exported for callers that hold a parsed `package.json` already).

**Core pseudo-plugins.** Core registers its own with `registerCorePlugin(id, activate)`. They are
**not** listed in `getStatus().plugins` — that array is the user's plugins — and they survive
`MEMDA_NO_PLUGINS=1`. `resetPluginHost({ includeCore: true })` drops them too; that is a test seam,
not a runtime mode, so a test that uses it puts them back afterwards through the module that owns
them (`lib/relay-constants.js` exposes `registerRelayPseudoPlugin()` for the relay).

**`markerHeader` in v1.** `api.ingress.registerListener` accepts `markerHeader` (an `x-…` name) and
records it on the listener, but core does not yet strip or trust a per-listener header: v1's
request-provenance reads the socket mark only, and the one forwarding header it strips is the
relay's fixed `x-ctm-relay-tunnel` (`packages/shared/request-provenance.js` and its vendored Memda copy).
Treat `markerHeader` as forward-compatible metadata, never as a security boundary.

### Core consumers of the credentials/auth namespaces

Two core sites read these registries instead of hard-coding a vendor, so removing the
plugin (or running with `MEMDA_NO_PLUGINS=1`) leaves core exactly as shipped:

- **CTM key detection** (`GET /api/setup/detect-key?provider=…`, `packages/ctm/lib/api/setup.js`)
  runs `runCredentialDetectors({ provider })` before its macOS Keychain and shell-env steps;
  the first detector hit with headers/base URL is returned as the wizard's Portkey-shaped
  `gateway` payload, and the detector's `source` labels it.
- **CTM setup wizard writes** (`POST /api/setup/provider` and `POST /api/setup/test-provider`,
  `packages/ctm/lib/api/setup-wizard-handlers.js`) validate a submitted `auth_method`
  with `isValidAuthMethod(id)` — true for the built-in methods and for every
  `api.auth.registerMethod({ id })` — read at call time, so the accepted set tracks whatever is loaded.
