'use strict';

// The Lead tab's rows: only the
// models THIS session's CLI can actually switch to, never the whole catalog.
//   Claude: the four `--model` aliases (always present, they need no catalog) plus the Anthropic
//           models of Memda's coding catalog, as the undated id Claude Code accepts.
//   Codex:  the CLI's own `model/list` (a short-lived `codex app-server`, lib/codex-default-model.js).
// Everything else in the catalog is only COUNTED (`not_switchable_count`), never listed as clickable:
// the picker footer says "N models not switchable on this CLI" and points at the Delegate tab.
//
// Pure state: the catalog reader and the Codex lister are injected; the answer is cached ~5 min per
// agent (one in-flight load shared), so opening the picker repeatedly costs neither a catalog walk
// nor a `codex app-server` spawn. Past the TTL — or while Memda fails — the last GOOD answer is
// served immediately and revalidated in the background, so a hanging
// Memda never delays the picker; /api/internal/model-registry/changed drops both caches.
//
// Separates the two lifetimes this module used to conflate:
//   EXPENSIVE  the per-agent catalog/native-list rows above. Unchanged: 5 min TTL, one shared
//              in-flight load, lastGood/stale-if-error and registry invalidation. A settlement only
//              owns the cache while its generation, its cache entry and its own in-flight attempt are
//              all still the current ones — an older load can never store, delete or clear a newer
//              one, under any branch. A load that lost its generation answers the typed
//              `model_options_superseded` refusal instead of relabeling pre-change rows as current.
//   SMALL      the CLI's own configured global default, read from its config file on EVERY get, in
//              parallel with (never cached with) the expensive rows. The read is bounded to 64 KiB
//              UTF-8, distinguishes absent / invalid / unavailable, and is normalized into a small
//              record whose `config_revision` digest is published. `cli_default` describes the
//              CONFIGURED global only: never a served/effective model and never a session policy.

const crypto = require('crypto');
const { stripSessionModelAlias } = require('./memda-session-model-catalog');
const { CLAUDE_ALIASES, isSwitchableModel } = require('./lead-model-switch');
const { isValidOverrideModel, isValidEffort } = require('./launch-model-override');
const { parseClaudeModel, resolveReasoningControl } = require('@memda/shared/reasoning-control');
const { scanTomlStatements } = require('./agent-hooks-codex-toml');
const { projectNativeModelArguments } = require('./session-model-launch-policy');
// The ONE ACP config-option readers (lib/session-create/dsh-session.js), so the
// picker read, the owner bind and the runtime's setModel/setEffort agree on what the bridge offers.
const { findModelOption, findEffortOption, plainModelIdFromConfigValue, configOptionEntries } = require('./session-create/dsh-session');
const { servesAnthropicMessages, anthropicDeployments } = require('./acp/dsh-route-patch');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { codexHome } = require('./codex-paths');

const CACHE_TTL_MS = 5 * 60 * 1000;
const SUPPORTED_AGENTS = ['claude', 'codex', 'opencode', 'dsh'];
const ALIAS_LABELS = Object.freeze({ opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable' });
// The configured global is SMALL. Both the production reader and the injected-reader normalizer
// apply this same UTF-8 byte bound, so "over the cap" is one state, not two.
const CONFIG_READ_LIMIT_BYTES = 64 * 1024;
// The internal name of the typed supersession answer. It is a private sentinel (never published):
// get() turns it into the HTTP refusal, so no caller can mistake a lost generation for stale rows.
const SUPERSEDED = Symbol('lead-model-options-superseded');
const CONFIG_REVISION_DOMAIN = 'ctm-lead-model-options-config-v1';

// --- CLI default ---------------------------------------------------------------------------
// The Lead tab's first group is the CLI's own configured default, read from each CLI's real config
// file. Never guessed: an unreadable/invalid file means "no default", so group 1 is omitted.
// Injectable (deps) so tests never touch the real home directory.

// Bounded and asynchronous — open, read at most limit+1 bytes, close. A bare readFile would
// buffer an arbitrarily large file before any bound could be applied (and main-thread-lint bans
// sync fs I/O on the request path). The `+1` byte is what separates "exactly at the cap" from
// "over the cap"; an over-cap file is `invalid`, never a truncated-and-coerced value.
async function readBoundedConfigFile(file) {
  let handle = null;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    // A missing file is the ordinary case (the CLI's built-in default). Any OTHER open failure is a
    // read failure and is reported as `unavailable` — never as a false absence.
    return { state: error && error.code === 'ENOENT' ? 'absent' : 'unavailable' };
  }
  try {
    const buffer = Buffer.allocUnsafe(CONFIG_READ_LIMIT_BYTES + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    if (filled > CONFIG_READ_LIMIT_BYTES) return { state: 'invalid' };
    return { state: 'text', text: buffer.toString('utf8', 0, filled) };
  } catch (error) {
    void error; /* REPORT: a mid-read failure is `unavailable`; the error text is never published */
    return { state: 'unavailable' };
  } finally {
    /* CLOSE: the handle is always released, success or failure. A close failure cannot change an
       already-decided answer, so it is absorbed rather than turned into a second error path. */
    try { await handle.close(); } catch (error) { void error; }
  }
}

// $CLAUDE_CONFIG_DIR/settings.json, else ~/.claude/settings.json. async: the read never blocks the
// main thread. Returns the bounded read state; the file path is NEVER part of the result.
async function defaultReadClaudeSettings() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
  return readBoundedConfigFile(file);
}

// $CODEX_HOME/config.toml, else ~/.codex/config.toml. async, like the Claude reader above.
async function defaultReadCodexConfigToml() {
  return readBoundedConfigFile(path.join(codexHome(), 'config.toml'));
}

// The reader contract is unchanged for injected readers — `() => ({ path, text } | null)` —
// and the production readers above return the same `{ text }` plus the fixed non-text states. The
// `path` is accepted and ignored: it is never hashed, published or logged.
function boundedConfigText(text) {
  if (typeof text !== 'string') return { state: 'invalid' };
  return Buffer.byteLength(text, 'utf8') > CONFIG_READ_LIMIT_BYTES ? { state: 'invalid' } : { state: 'text', text };
}

// `null` is the ONE licensed absence (the brief's legacy reader contract). Every other malformed
// outcome — `undefined`, a primitive, `{ text: 7 }`, an unrecognized `state` — is a reader that
// FAILED to prove what the configuration says, so it is `invalid`: reading it as `absent` would let
// the Codex native-list fallback publish a default from a configuration CTM never actually read.
async function readConfigText(reader) {
  let read;
  try { read = await reader(); }
  catch (error) {
    void error; /* REPORT: a reader that throws is a read failure, never a false absence */
    return { state: 'unavailable' };
  }
  if (read === null) return { state: 'absent' };
  if (typeof read !== 'object' || Array.isArray(read)) return { state: 'invalid' };
  if (typeof read.text === 'string') return boundedConfigText(read.text);
  if (read.state === 'absent' || read.state === 'invalid' || read.state === 'unavailable') return { state: read.state };
  return { state: 'invalid' };
}

// --- the SMALL configured-global record --------------------------------------------------
// One frozen record per get, describing what the CLI's own configuration says. Every field is a
// bounded scalar: no raw text, path, env value or credential is ever carried, hashed or published.
//   source       where the claim came from ('claude-settings' | 'codex-config' | 'codex-model-list')
//   modelState   'configured' | 'absent' | 'invalid' | 'unavailable'
//   model        the bounded configured model, else null
//   effortState  the same four states for the CLI's configured effort
//   effort       the bounded configured effort, else null
//   revision     sha256 (64 lower hex) over the five fields above, and nothing else
function stateOnlyConfigRecord(state) {
  return { source: null, modelState: state, model: null, effortState: state, effort: null };
}

// A present-but-empty value is "no configured default"; a wrong type or a value outside the bounded
// grammar is `invalid`. Never coerced: a number, a nested object or a raw multi-line blob is not a
// model string.
function boundedConfigField(settings, key, validate) {
  if (!Object.hasOwn(settings, key)) return { state: 'absent', value: null };
  const raw = settings[key];
  if (typeof raw !== 'string') return { state: 'invalid', value: null };
  const trimmed = raw.trim();
  if (!trimmed) return { state: 'absent', value: null };
  if (!validate(trimmed)) return { state: 'invalid', value: null };
  return { state: 'configured', value: trimmed };
}

// Claude's configured global: the TOP-LEVEL `model` string in settings.json plus the top-level
// `effortLevel`. Both are validated by the existing bounded validators (the effort against the CLI's
// own level set, see isCliEffort); nothing else is read.
function claudeConfigRecord(read) {
  if (read.state !== 'text') return stateOnlyConfigRecord(read.state);
  let settings;
  try { settings = JSON.parse(read.text); }
  catch (error) { void error; /* REPORT: malformed settings.json is `invalid`, not an absence */ return stateOnlyConfigRecord('invalid'); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return stateOnlyConfigRecord('invalid');
  const model = boundedConfigField(settings, 'model', isValidOverrideModel);
  const effort = boundedConfigField(settings, 'effortLevel', isCliEffort);
  return { source: 'claude-settings', modelState: model.state, model: model.value,
    effortState: effort.state, effort: effort.value };
}

// The FILE side of the assignment syntax. Codex's `-c KEY=VALUE` grammar deliberately accepts a bare
// identifier (a CLI override is not a TOML document), but `config.toml` IS TOML: there the value must
// be a quoted string, and an outside-string `#` starts a comment (the rest of the line is not part of
// the value). Adapting that boundary here keeps exactly ONE scalar/model grammar — the accepted L1
// projection below — while refusing files the CLI itself would not load.
//
// Returns the quoted string TOKEN (quotes included) or null when the line is not a
// `key = "string"` assignment followed only by an optional comment.
function tomlStringToken(line) {
  const eq = line.indexOf('=');
  if (eq < 0) return null;
  const rest = line.slice(eq + 1);
  let i = 0;
  while (i < rest.length && /\s/.test(rest[i])) i += 1;
  const quote = rest[i];
  if (quote !== '"' && quote !== "'") return null; // bare/number/boolean/date/array/table: not a TOML string
  let token = quote;
  let escaped = false;
  i += 1;
  let closed = false;
  for (; i < rest.length; i += 1) {
    const ch = rest[i];
    token += ch;
    if (quote === '"' && escaped) { escaped = false; continue; }
    if (quote === '"' && ch === '\\') { escaped = true; continue; }
    if (ch === quote) { closed = true; i += 1; break; }
  }
  if (!closed) return null; // unterminated string
  const tail = rest.slice(i).trim();
  if (tail && !tail.startsWith('#')) return null; // trailing junk that is not a comment
  return token;
}

// Codex's configured global: the TOP-LEVEL `model` / `model_reasoning_effort` before the first
// table header (a profile's own key is deliberately ignored — this is the configured GLOBAL claim).
// The extracted value TOKEN is projected by the ACCEPTED L1 `-c KEY=VALUE` projection, so there is
// exactly one bounded TOML scalar grammar in the codebase (a JSON double-quoted string or a
// single-quoted literal, the two TOML string forms the projection also accepts). Numbers, booleans,
// dates, arrays, tables, bare identifiers and multi-line statements are refused rather than coerced,
// and nothing is executed.
function projectTomlConfigStatement(scan, statement, kind) {
  if (!statement) return { state: 'absent', value: null };
  // A statement spanning more than one line is a multi-line/unterminated value: `invalid`.
  if (statement.end !== statement.start) return { state: 'invalid', value: null };
  const line = scan.lines[statement.start];
  if (typeof line !== 'string') return { state: 'invalid', value: null };
  const token = tomlStringToken(line);
  if (token === null) return { state: 'invalid', value: null };
  // The key is the SCANNER's own normalized spelling, so a quoted `"model"` is the same TOML key as
  // a bare `model` (the projection's conservative refusal of quoted `-c` keys is a CLI-argv rule).
  const projection = projectNativeModelArguments({ agentType: 'codex', args: ['-c', `${statement.key}=${token}`] });
  if (!projection || projection.status !== 'ready') return { state: 'invalid', value: null };
  const spans = kind === 'model' ? projection.models : projection.efforts;
  if (!Array.isArray(spans) || spans.length !== 1) return { state: 'invalid', value: null };
  return { state: 'configured', value: spans[0].value };
}

function codexConfigRecord(read) {
  if (read.state !== 'text') return stateOnlyConfigRecord(read.state);
  const scan = scanTomlStatements(read.text);
  // A file whose multi-line construct never closes is malformed TOML: `invalid`, never "absent"
  // (which would hand the missing-model fallback a configuration CTM could not actually read).
  if (!scan.balanced) return stateOnlyConfigRecord('invalid');
  // TOML forbids redefining a key, so two top-level assignments of a relevant key make the whole
  // document malformed: the FIRST one must never be published as the configured global.
  const topLevel = (key) => scan.statements.filter((s) => s.table === null && s.kind === 'key' && s.key === key);
  const models = topLevel('model');
  const efforts = topLevel('model_reasoning_effort');
  if (models.length > 1 || efforts.length > 1) return stateOnlyConfigRecord('invalid');
  const model = projectTomlConfigStatement(scan, models[0], 'model');
  const effort = projectTomlConfigStatement(scan, efforts[0], 'effort');
  return { source: 'codex-config', modelState: model.state, model: model.value,
    effortState: effort.state, effort: effort.value };
}

function finalizeConfigRecord(record) {
  // The digest covers the normalized claim ACTUALLY used and nothing else — never a path, the
  // raw JSON/TOML text, an environment value or a credential. Array (not object) encoding keeps the
  // field order and the absent/invalid/unavailable distinctions explicit.
  const revision = crypto.createHash('sha256').update(JSON.stringify([
    CONFIG_REVISION_DOMAIN, record.source, record.modelState, record.model, record.effortState, record.effort,
  ]), 'utf8').digest('hex');
  return Object.freeze({ ...record, revision });
}

function readConfigRecordFor(agent, reader) {
  return readConfigText(reader).then((read) => finalizeConfigRecord(
    agent === 'claude' ? claudeConfigRecord(read) : codexConfigRecord(read),
  ));
}

// A config whose TEXT parsed but whose model or effort operand is outside its bounded grammar is
// `invalid` as a WHOLE: no field of an unreadable configuration is published as a default, and the
// native list never stands in for a configuration CTM could not read.
function configUsable(record) {
  const usable = (state) => state === 'configured' || state === 'absent';
  return usable(record.modelState) && usable(record.effortState);
}

// The Codex native list is a FALLBACK for the configured global, and only under the exact
// conditions that make it a configuration fact: the config file is genuinely ABSENT (or parsed with
// no configured model), never invalid or unreadable, and the `isDefault` row comes from this
// generation's accepted native list. It never becomes a served/effective model claim.
function applyCodexListFallback(record, agent, value) {
  if (agent !== 'codex' || !configUsable(record) || record.modelState !== 'absent') return record;
  const rows = value && Array.isArray(value.rows) ? value.rows : [];
  const row = rows.find((candidate) => candidate && candidate.is_default === true && candidate.kind === 'model');
  if (!row || !isValidOverrideModel(row.value)) return record;
  return finalizeConfigRecord({ ...record, source: 'codex-model-list', modelState: 'configured', model: row.value });
}

// `{value, source}` or null — the picker's group 1. Describes the CONFIGURED global only.
function publicCliDefault(record) {
  if (!configUsable(record) || record.modelState !== 'configured' || !record.model) return null;
  return { value: record.model, source: record.source };
}

// --- Claude Code CLI `--effort` levels (the ONE place) -------------------------------------------------
// The CLI accepts low medium high xhigh max. Which a model supports, and its default, per
// https://code.claude.com/docs/en/model-config : Fable 5.1/5, Opus 5.5, Sonnet 5.5, Haiku 5.5, Opus 5,
// Sonnet 5, Opus 4.8, Opus 4.7 take all five; Opus 4.6 and Sonnet 4.6 lack xhigh; models not listed
// (e.g. Haiku 4.5) take none. Defaults: Opus/Sonnet/Haiku 5.5 -> medium, Opus 4.7 -> xhigh, other
// supported -> high. The support ladder is packages/shared/reasoning-control.js (it encodes exactly this
// matrix for the API), intersected here with the CLI set so the API-only 'off' never leaks in.
const CLI_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// The CLI's own effort vocabulary is the ONE bounded set (above). `isValidEffort` is the looser
// `--effort` OPERAND shape (2..12 lower-case letters), so on its own it admits spellings such as
// 'turbo' that this CLI never accepts; a configured global claiming one of those is not a readable
// configuration, so the record is `invalid` as a whole and no default is published from it.
const isCliEffort = (value) => CLI_EFFORTS.includes(value) && isValidEffort(value);
// Aliases mean the latest of their family (docs: 5.5 / Fable 5.1); resolved here to that model's id.
const ALIAS_CURRENT_MODEL = Object.freeze({
  opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-1',
});

function claudeEfforts(value) {
  const modelId = ALIAS_CURRENT_MODEL[value] || value;
  const supported = new Set(resolveReasoningControl({ providerType: 'anthropic', modelId }).values.map((o) => o.value));
  const values = CLI_EFFORTS.filter((e) => supported.has(e));
  if (!values.length) return { values: [], model_default: null };
  const parsed = parseClaudeModel(modelId);
  let modelDefault = 'high';
  if (parsed && parsed.family !== 'fable' && parsed.major === 5 && parsed.minor === 5) modelDefault = 'medium';
  else if (parsed && parsed.family === 'opus' && parsed.major === 4 && parsed.minor === 7) modelDefault = 'xhigh';
  return { values, model_default: modelDefault };
}

function aliasRows() {
  return CLAUDE_ALIASES.map((alias) => ({
    value: alias,
    label: ALIAS_LABELS[alias] || alias,
    sublabel: 'Always the latest ' + (ALIAS_LABELS[alias] || alias) + ' Claude Code offers',
    kind: 'alias',
    efforts: claudeEfforts(alias),
  }));
}

// The id Claude Code takes for a catalog row: no `@vendor/` prefix, no `@default`/`@latest`/date
// decoration. '' when the row is not an Anthropic model or the id would not be accepted.
function claudeModelValue(row) {
  const raw = String((row && (row.model_id || row.modelId)) || '').trim().replace(/^@[^/]+\//, '').replace(/^anthropic\//i, '');
  const value = stripSessionModelAlias(raw);
  if (!/^claude-/i.test(value)) return '';
  if (!isValidOverrideModel(value) || !isSwitchableModel('claude', value)) return '';
  return value;
}

function catalogUsable(row) {
  return !!row && row.enabled !== false && row.enabled !== 0 && row.selectable !== false && row.coding_capable !== false;
}

// Anthropic catalog rows -> switchable Claude rows (deduped by value, aliases never repeated).
function claudeCatalogRows(catalogRows) {
  const seen = new Set(CLAUDE_ALIASES);
  const out = [];
  for (const row of catalogRows) {
    if (!catalogUsable(row)) continue;
    const value = claudeModelValue(row);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push({
      value,
      label: String(row.display_name || row.displayName || value).replace(/@(default|latest|\d{6,8})\b/gi, '').trim() || value,
      sublabel: value,
      kind: 'model',
      efforts: claudeEfforts(value),
    });
  }
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

function codexRows(models) {
  return models.map((m) => ({
    value: m.model,
    label: m.displayName || m.model,
    sublabel: m.description || m.model,
    kind: 'model',
    efforts: {
      values: Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map(String) : [],
      model_default: m.defaultReasoningEffort || null,
    },
    ...(m.isDefault ? { is_default: true } : {}),
  }));
}

// --- DeepSeek Harness routes -----------------------------------------------------------------------
// dsh takes NO argv model and has no CLI catalog of its own: its Lead rows are the Memda routes
// that can carry an ACP child, one row per (route, model). The predicate is lib/acp/dsh-route-patch.js's
// own pair — the route advertises `anthropic-messages` in `upstream_apis` AND has at least one
// `anthropic-messages` deployment (the deployment's Bearer path exists only on that wire) — so the picker,
// the create card and `prepareDshRoute` can never disagree about which routes exist. Read from the SAME
// redacted worker-route feed the dsh launch uses (`oauthProxySupervisor.listWorkerRoutes()`, the
// `dshRouteDeps.listRoutes` wiring in server.js).
function dshRoutesFromFeed(routes) {
  const out = [];
  for (const route of (Array.isArray(routes) ? routes : [])) {
    if (!route || typeof route.id !== 'string' || !route.id) continue;
    if (route.enabled === false || route.enabled === 0 || route.routable === false) continue;
    if (!servesAnthropicMessages(route)) continue;
    const models = [];
    for (const deployment of anthropicDeployments(route)) {
      const wire = deployment.wireModelId.trim();
      if (wire && !models.includes(wire)) models.push(wire);
    }
    if (!models.length) continue;
    out.push({ routeAlias: String(route.id), name: String(route.name || route.display_name || route.id), models });
  }
  return out;
}

// Production's route reader: the worker-route feed above, projected into `[{routeAlias, name, models}]`.
// Lazy for the same reason as `listOpencodeModels` below: a caller that injects its own reader (every
// test, and a host that already holds one) never loads the proxy supervisor.
async function defaultListDshRoutes() {
  return dshRoutesFromFeed(await require('./oauth-proxy-supervisor').listWorkerRoutes());
}

// The live ACP child's own `configOptions` for this session, or null when it is not running. The
// production runtime holds them in memory on its own process entry
// (`lib/acp/dsh-session-runtime.js` `get(id).configOptions`), so the wiring belongs where
// that runtime instance is in scope (the `createLeadModelOptions` call site). With no reader the tab
// still answers (gateway rows only), which is exactly what a parked/childless dsh session gets.
const noDshConfigOptions = () => null;

// A dsh tab ALSO offers the models ITS OWN live child advertises on the route
// it is running right now. Those rows carry NO `route_id` (the same route), so a pick from them is an
// in-place `session/set_config_option` and never a relaunch. Built fresh on every get —
// never cached with the route rows, which describe Memda's catalog, not this child — and the caller's
// cached `value` object is never mutated.
function dshSessionRows(agent, value, sessionId, getDshConfigOptions) {
  if (agent !== 'dsh') return value;
  let configOptions = null;
  try { configOptions = getDshConfigOptions(String(sessionId || '')); }
  catch (error) { void error; /* REPORT: a failing reader means "no live child", i.e. gateway rows only */ }
  if (!Array.isArray(configOptions) || !configOptions.length) return value;
  const modelOption = findModelOption(configOptions);
  const rows = [];
  for (const entry of configOptionEntries(modelOption)) {
    const plain = plainModelIdFromConfigValue(entry.value);
    if (!plain) continue;
    rows.push({ kind: 'model', value: plain, label: entry.name || plain });
  }
  const effortOption = findEffortOption(configOptions);
  const levels = configOptionEntries(effortOption).map((entry) => entry.value);
  return {
    ...value,
    rows: rows.concat(Array.isArray(value.rows) ? value.rows : []),
    efforts: { values: levels, model_default: null },
  };
}

/**
 * @param {object} deps
 * @param {(sessionId: string) => ({ type: string, agent: string|null }|null)} deps.getSessionInfo
 * @param {() => Promise<object[]>} deps.loadCatalog   Memda coding-catalog rows (rejects when Memda is unreachable)
 * @param {() => Promise<{ state: string, reason?: string, error?: string, models: object[] }>} deps.listCodexModels
 * @param {(opts?: object) => Promise<object[]>} [deps.listOpencodeModels]  `<opencode> models --verbose`
 *   rows (lib/opencode-cli.js `opencodeCatalog`). Rejects with `.code === 'opencode_catalog_unavailable'`.
 * @param {() => Promise<object[]>} [deps.listDshRoutes]  the Anthropic-messages routes a dsh child may
 *   run on, `[{ routeAlias, name, models: string[] }]`. Absent = the real worker-route feed
 *   (lib/oauth-proxy-supervisor.js `listWorkerRoutes()`); rejects into `list_error`.
 * @param {(sessionId: string) => (object[]|null)} [deps.getDshConfigOptions]  the live dsh child's own
 *   ACP `configOptions`, or null/absent when it is not running (gateway rows only).
 * @param {() => ({ path?: string, text: string }|{ state: string }|null|Promise<object|null>)} [deps.readClaudeSettings]
 *   `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`. The legacy `{ path, text }` shape
 *   is still accepted (the path is ignored); `null` means "no config file".
 * @param {() => ({ path?: string, text: string }|{ state: string }|null|Promise<object|null>)} [deps.readCodexConfigToml]
 *   `$CODEX_HOME/config.toml`, else `~/.codex/config.toml`, same contract.
 * @param {() => number} [deps.now]
 */
function createLeadModelOptions({
  getSessionInfo, loadCatalog, listCodexModels,
  listOpencodeModels = () => require('./opencode-cli').opencodeCatalog(),
  listDshRoutes = defaultListDshRoutes,
  getDshConfigOptions = noDshConfigOptions,
  readClaudeSettings = defaultReadClaudeSettings,
  readCodexConfigToml = defaultReadCodexConfigToml,
  now = Date.now,
}) {
  // agent -> { at, value } (fresh, TTL below) plus, across loads: `lastGood` (the most recent
  // answer with no catalog_error/list_error — no TTL: only a good load replaces it and only
  // invalidate() clears it), `lastError` (set when the most recent COMPLETED load failed, so a
  // stale answer served after it carries catalog_stale/catalog_error and one served after a merely
  // TTL-expired good load does not), and `pending`/`gen` while a load is in flight. `gen` is the
  // generation the in-flight load started under: invalidate() bumps the generation and clears the
  // map, so a load that finishes after invalidate() must not store its (pre-change) answer.
  // Stale-while-revalidate: with no fresh value but a lastGood, get() answers the last good
  // rows immediately and revalidates in the background — a hanging Memda never delays the picker.
  const cache = new Map();
  let generation = 0;

  async function build(agent) {
    // OpenCode: the rows
    // are the CLI's OWN `models --verbose` catalog -- Memda's coding catalog describes Anthropic
    // routes, not OpenCode providers, so it is neither read nor counted here.
    if (agent === 'opencode') return buildOpencode();
    // dsh: its rows are the routes that can
    // carry an ACP child, never Memda's coding-catalog rows (which describe Anthropic CLI providers).
    if (agent === 'dsh') return buildDsh();
    let catalogRows = null;
    let catalogError = '';
    let catalogErrorCode = '';
    try {
      const loaded = await loadCatalog();
      catalogRows = Array.isArray(loaded) ? loaded.filter(catalogUsable) : [];
    } catch (error) {
      // REPORT: the catalog only feeds the footer count (Codex) and the extra Anthropic rows (Claude);
      // an unreachable Memda is said in `catalog_error`, never silently shown as "0 hidden".
      catalogError = String(error && error.message || error).slice(0, 200);
      // Carry Memda's structured code through so the picker footer can say
      // "brain reads unavailable" (MEMDA_QUERY_SERVICE_UNAVAILABLE) instead of a generic error.
      catalogErrorCode = String(error && (error.code || (error.upstream && error.upstream.code)) || '').slice(0, 80);
    }
    let rows;
    let source;
    let listError = '';
    if (agent === 'claude') {
      rows = aliasRows().concat(catalogRows ? claudeCatalogRows(catalogRows) : []);
      source = catalogRows ? 'aliases+catalog' : 'aliases';
    } else {
      const listed = await listCodexModels();
      if (listed.state === 'listed') rows = codexRows(listed.models);
      else { rows = []; listError = `${listed.reason || 'failed'}: ${listed.error || ''}`.slice(0, 200); }
      source = 'codex-app-server';
    }
    // Count by catalog ROW: a catalog model is switchable on this CLI when the CLI would accept it
    // (Claude: an Anthropic id; Codex: an id in the CLI's own list). The rest is the footer count.
    let notSwitchable = null;
    if (catalogRows) {
      const codexSet = new Set(rows.map((r) => String(r.value).toLowerCase()));
      const matches = (row) => (agent === 'claude'
        ? !!claudeModelValue(row)
        : codexSet.has(String(row.model_id || row.modelId || '').trim().replace(/^@[^/]+\//, '').toLowerCase()));
      notSwitchable = catalogRows.filter((row) => !matches(row)).length;
    }
    return {
      agent,
      source,
      rows,
      not_switchable_count: notSwitchable,
      ...(catalogError ? { catalog_error: catalogError } : {}),
      ...(catalogErrorCode ? { catalog_error_code: catalogErrorCode } : {}),
      ...(listError ? { list_error: listError } : {}),
    };
  }

  function forAgent(agent) {
    return forAgentOf(entryFor(agent));
  }

  // The OpenCode rows: whatever the installed CLI lists, or none plus the typed reason (a
  // pick must equal a catalog row, so an unreadable catalog yields NO clickable rows -- never a
  // guessed one). `not_switchable_count` is null on purpose: Memda's catalog says nothing about
  // OpenCode providers, so there is no honest count to publish.
  async function buildOpencode() {
    let rows = [];
    let listError = '';
    try {
      const listed = await listOpencodeModels();
      rows = Array.isArray(listed) ? listed : [];
    } catch (error) {
      // REPORT: the picker footer shows this (same `list_error` field Codex uses); nothing is thrown.
      const code = String((error && error.code) || 'opencode_catalog_unavailable');
      const message = String((error && error.message) || error || '').trim();
      listError = (message.startsWith(code) ? message : `${code}: ${message}`).slice(0, 200);
    }
    return {
      agent: 'opencode',
      source: 'opencode-cli',
      rows,
      not_switchable_count: null,
      ...(listError ? { list_error: listError } : {}),
    };
  }

  // The dsh rows: one `gateway` row per (route, model), labelled with the model id and sub-labelled with
  // the route's display name (the same two strings a Claude gateway row shows). `not_switchable_count`
  // is null for the same reason as OpenCode's: Memda's coding catalog says nothing about which models a
  // dsh child may run, so there is no honest count of "hidden" rows.
  async function buildDsh() {
    let routes = [];
    let listError = '';
    try {
      const listed = await listDshRoutes();
      routes = Array.isArray(listed) ? listed : [];
    } catch (error) {
      // REPORT: the picker footer shows this (the same `list_error` field Codex and OpenCode use).
      const code = String((error && error.code) || 'dsh_routes_unavailable');
      const message = String((error && error.message) || error || '').trim();
      listError = (message.startsWith(code) ? message : `${code}: ${message}`).slice(0, 200);
    }
    const rows = [];
    for (const route of routes) {
      if (!route || typeof route.routeAlias !== 'string' || !route.routeAlias) continue;
      const name = String(route.name || route.routeAlias);
      for (const model of (Array.isArray(route.models) ? route.models : [])) {
        const value = String(model || '').trim();
        if (!value) continue;
        rows.push({ kind: 'gateway', value, route_id: route.routeAlias, label: value, sublabel: name });
      }
    }
    return {
      agent: 'dsh',
      source: 'dsh-routes',
      rows,
      not_switchable_count: null,
      ...(listError ? { list_error: listError } : {}),
    };
  }

  // The per-generation entry holder. It is deliberately ONE object per (agent, generation): a
  // background revalidation mutates this object in place, so an answer already delivered under the
  // same generation keeps matching the accepted expensive entry even while a revalidation runs.
  function entryFor(agent) {
    const existing = cache.get(agent);
    if (existing && existing.gen === generation) return existing;
    const entry = {
      agent, gen: generation, at: 0, value: null, lastGood: null, lastError: null, lastErrorCode: null,
      pending: null, attempt: null,
    };
    cache.set(agent, entry);
    return entry;
  }

  /**
   * The EXPENSIVE rows for one agent. Resolves `{ value, entry }`, or the private SUPERSEDED
   * sentinel when this load no longer owns the cache entry (a newer attempt, or invalidate()).
   * A genuinely thrown loader error still rejects — but only for the attempt that owns the entry.
   */
  function forAgentOf(entry) {
    // The entry OWNS its agent: it is the only key under which the cache map holds it, so every
    // settlement comparison below (ownership, storage) resolves against the same cache slot.
    const agent = entry.agent;
    if (entry.pending) return entry.pending;
    // A fresh answer lives CACHE_TTL_MS; lastGood (below) lives until invalidate().
    if (entry.value && now() - entry.at < CACHE_TTL_MS) return Promise.resolve({ value: entry.value, entry });
    const attempt = { gen: entry.gen };
    // lastGood/lastError survive the load in flight, so a failure right after a good answer still
    // has them (a stale answer served while this load runs must keep the failure's flags): the entry
    // is mutated in place, never replaced, so nothing has to be re-seeded here.
    const prevLastGood = entry.lastGood;
    // EVERY settlement branch — success, error, null, delete, background — is owned by this
    // exact attempt AND this exact entry AND this generation. `cache.get(agent) === entry` is what
    // stops a pre-invalidate load from storing or clearing the NEWER entry under it.
    const owns = () => entry.gen === generation && cache.get(agent) === entry && entry.attempt === attempt;
    const pending = build(agent).then((value) => {
      if (!owns()) return SUPERSEDED;
      entry.pending = null;
      entry.attempt = null;
      if (!value.list_error && !value.catalog_error) {
        entry.at = now(); entry.value = value; entry.lastGood = value;
        entry.lastError = null; entry.lastErrorCode = null;
      } else if (prevLastGood) {
        // A failed load is not cached as fresh (at: 0): the next open serves the stale rows and
        // revalidates again instead of pinning an outage for 5 minutes. lastError records that the
        // most recent COMPLETED load failed, so a stale answer served after it carries the flags;
        // one served after a merely-TTL-expired successful load does not.
        entry.at = 0; entry.value = null; entry.lastGood = prevLastGood;
        entry.lastError = value.catalog_error || value.list_error || 'load_failed';
        entry.lastErrorCode = value.catalog_error_code || '';
      } else {
        entry.at = 0; entry.value = null; entry.lastGood = null;
        entry.lastError = null; entry.lastErrorCode = null;
      }
      return { value, entry };
    }, (error) => {
      // An attempt that no longer owns the entry reports supersession instead of its obsolete
      // failure — and touches nothing, so it can never clear a newer accepted answer.
      if (!owns()) return SUPERSEDED;
      // RETHROW below: a thrown loader error stays a rejected get (build's own catch owns the
      // catalog error). lastGood survives it — only a successful load replaces lastGood and only
      // invalidate() clears it — so a later failure still has a good answer to serve.
      entry.pending = null;
      entry.attempt = null;
      entry.at = 0; entry.value = null; entry.lastGood = prevLastGood;
      entry.lastError = prevLastGood ? (String(error && error.message || error).slice(0, 200) || 'load_failed') : null;
      entry.lastErrorCode = prevLastGood ? String(error && error.code || '') : null;
      throw error;
    });
    entry.attempt = attempt;
    entry.pending = pending;
    return pending;
  }

  // Stale-while-revalidate: with no fresh value but a lastGood on record, the caller gets the
  // good rows NOW and a revalidation runs in the background (never awaited here). `lastError` is
  // set only when the most recent COMPLETED load failed, so a merely-expired answer is served
  // unflagged while a post-failure one says catalog_stale + catalog_error. With no lastGood at all
  // (cold cache, or invalidate() just ran) there is nothing to serve — the caller awaits the load,
  // which is today's behavior.
  function staleCandidate(agent) {
    const hit = cache.get(agent);
    // lastGood is only ever reached through an entry of the current generation: invalidate() clears
    // the map, so no old-generation row can be relabeled as current.
    if (!hit || hit.gen !== generation || !hit.lastGood) return null;
    // A still-fresh answer serves from forAgent's TTL hit below; no revalidation is owed.
    if (hit.value && now() - hit.at < CACHE_TTL_MS) return null;
    if (!hit.pending) {
      // Exactly one background load at a time: forAgent stores its raw pending in the cache, so
      // every later get() joins THIS load (singleflight), and nobody ever awaits it here.
      const raw = forAgentOf(hit);
      // HANDLE: a background revalidation has no caller to reject to. The error is already
      // REPORTED by forAgent's settle path (recorded as `lastError`, which the next stale answer
      // carries); this derived catch only absorbs the rejection so it is not unhandled.
      raw.catch((error) => { void error; /* expected: forAgent already recorded this as lastError */ });
    }
    const stale = { ...hit.lastGood };
    if (hit.lastError) {
      stale.catalog_stale = true;
      // 'load_failed' is the guard value for an error with no usable text: stale, but no invented error.
      if (hit.lastError !== 'load_failed') stale.catalog_error = hit.lastError;
      // The structured code rides along with catalog_error so the picker
      // can name a brain-read outage on the stale-while-revalidate answer too.
      if (hit.lastErrorCode) stale.catalog_error_code = hit.lastErrorCode;
    }
    return { value: stale, entry: hit };
  }

  // --- SMALL configured-global ownership ----------------------------------------------------
  // Per agent: the last issued invocation ordinal and the last ACCEPTED record. Both are cleared by
  // invalidate(), so a dropped generation can never be re-accepted by a later read.
  const configInvocation = new Map();
  const configAccepted = new Map();

  function beginConfigRead(agent, gen) {
    const ordinal = (configInvocation.get(agent) || 0) + 1;
    configInvocation.set(agent, ordinal);
    // OpenCode has no configured-global CTM may read; CTM never writes (or infers from) its
    // user config/state, so `absent` is the one honest record and NEITHER reader above runs. A dsh tab
    // is the same: the DeepSeek Harness has no CLI config file at all (CTM never injects a model
    // into dsh), so its record is the state-only `absent` one, published without opening any path.
    if (agent === 'opencode' || agent === 'dsh') {
      return { ordinal, gen, promise: Promise.resolve({ gen, ordinal, record: finalizeConfigRecord(stateOnlyConfigRecord('absent')) }) };
    }
    const reader = agent === 'claude' ? readClaudeSettings : readCodexConfigToml;
    const promise = readConfigRecordFor(agent, reader).then(
      (record) => ({ gen, ordinal, record }),
      (error) => {
        void error; /* REPORT: readConfigRecordFor already absorbs every read failure */
        return { gen, ordinal, record: finalizeConfigRecord(stateOnlyConfigRecord('unavailable')) };
      },
    );
    return { ordinal, gen, promise };
  }

  function acceptConfigRecord(agent, ordinal, record) {
    const accepted = configAccepted.get(agent);
    // An accepted record is replaced only by a read that is NOT OLDER than the accepted invocation
    // WATERMARK. An older read with a different normalized revision is superseded; an equal revision
    // may share currentness (the same configuration read twice) without a needless refusal — but it
    // must never LOWER the watermark, or a still-older read with a DIFFERENT configuration would
    // then be "not older" than it and replace the newest accepted record. A read merely STARTING
    // never retires an already-accepted one — only a newer accepted RESULT does.
    const watermark = accepted ? accepted.ordinal : 0;
    if (ordinal < watermark && accepted.revision !== record.revision) return SUPERSEDED;
    configAccepted.set(agent, { ordinal: Math.max(ordinal, watermark), revision: record.revision });
    return record;
  }

  // The private receipt map. `isCurrent(out)` is true only for this exact answer object — a
  // spread, a structured clone or a JSON round-trip carries no receipt — and only while its
  // generation, its accepted expensive entry and its accepted config revision still hold.
  const receipts = new WeakMap();

  function isCurrent(out) {
    if (!out || typeof out !== 'object' || Array.isArray(out)) return false;
    const receipt = receipts.get(out);
    if (!receipt) return false;
    if (receipt.gen !== generation) return false;
    const entry = cache.get(receipt.agent);
    if (!entry || entry !== receipt.entry || entry.gen !== generation) return false;
    const accepted = configAccepted.get(receipt.agent);
    return !!accepted && accepted.revision === receipt.configRevision;
  }

  function supersededResponse() {
    return {
      status: 409,
      body: {
        ok: false,
        code: 'model_options_superseded',
        message: 'The session changed while its options were read. Refresh the picker.',
      },
    };
  }

  function publish(agent, entry, value, record) {
    const body = {
      ok: true,
      ...value,
      // The FRESH configured global, overriding the row-only cached value; this answer's own
      // generation and config digest. Nothing here claims a served/effective model or a session policy.
      cli_default: publicCliDefault(record),
      config_revision: record.revision,
      options_generation: generation,
    };
    const out = { status: 200, body };
    receipts.set(out, { agent, entry, gen: generation, configRevision: record.revision });
    return out;
  }

  /** @returns {Promise<{ status: number, body: object }>} */
  async function get(sessionId) {
    const info = sessionId ? getSessionInfo(String(sessionId)) : null;
    if (!info) return { status: 404, body: { ok: false, code: 'session_not_found' } };
    let reason = '';
    if (info.type === 'memda') reason = 'memda';
    else if (!info.agent || info.agent === 'shell') reason = 'shell';
    else if (!SUPPORTED_AGENTS.includes(info.agent)) reason = 'agent_unknown';
    if (reason) return { status: 409, body: { ok: false, code: 'lead_switch_unsupported', reason } };
    const agent = info.agent;
    // The SMALL configured global is read on EVERY get, in its own read and its own lifetime,
    // independently of the expensive catalog/list cache below (which may answer from its TTL).
    const config = beginConfigRead(agent, generation);
    // Stale-while-revalidate: a hanging or failed Memda never holds the picker open — the
    // last good rows answer immediately and the revalidation happens in the background.
    let value;
    let entry;
    const stale = staleCandidate(agent);
    if (stale) { value = stale.value; entry = stale.entry; }
    else {
      const loaded = await forAgent(agent);
      // The expensive entry lost its generation while this get awaited: answer the typed
      // supersession, never the pre-change rows and never the old load's own failure.
      if (loaded === SUPERSEDED) return supersededResponse();
      value = loaded.value;
      entry = loaded.entry;
    }
    const read = await config.promise;
    // This get's own config snapshot must still be the one that owns the answer.
    if (read.gen !== generation) return supersededResponse();
    const record = acceptConfigRecord(agent, read.ordinal, applyCodexListFallback(read.record, agent, value));
    if (record === SUPERSEDED) return supersededResponse();
    // A dsh tab's answer is the cached route rows PLUS the live child's own
    // in-route rows and effort levels. Only the dsh branch touches the cached object, and it returns a
    // fresh one, so the agent-level cache stays exactly what `buildDsh()` produced.
    return publish(agent, entry, dshSessionRows(agent, value, sessionId, getDshConfigOptions), record);
  }

  /**
   * The SAME answer
   * `get(sessionId)` produces for one agent's rows (its `rows`, `cli_default`, `source`, …), with NO
   * session lookup — the Settings control (`GET /api/models/lead-default`) validates and lists the
   * owner-default candidates from exactly the rows the chip picker shows. It reuses the identical
   * cache/singleflight/stale-while-revalidate path (`staleCandidate` + `forAgent` + `publish`), so a
   * caller that names an agent shares the ONE build that agent's `get()` would run.
   * @returns {Promise<{ status: number, body: object }>}
   */
  async function getForAgent(agent) {
    const wanted = String(agent || '');
    if (!SUPPORTED_AGENTS.includes(wanted)) {
      return { status: 409, body: { ok: false, code: 'lead_switch_unsupported', reason: 'agent_unknown' } };
    }
    // The configured global is read on EVERY read, in its own lifetime, exactly as get() does.
    const config = beginConfigRead(wanted, generation);
    let value;
    let entry;
    const stale = staleCandidate(wanted);
    if (stale) { value = stale.value; entry = stale.entry; }
    else {
      const loaded = await forAgent(wanted);
      if (loaded === SUPERSEDED) return supersededResponse();
      value = loaded.value;
      entry = loaded.entry;
    }
    const read = await config.promise;
    if (read.gen !== generation) return supersededResponse();
    const record = acceptConfigRecord(wanted, read.ordinal, applyCodexListFallback(read.record, wanted, value));
    if (record === SUPERSEDED) return supersededResponse();
    // No session id: a dsh child's live in-route rows are session-scoped, so this session-free read
    // answers the cached gateway rows only — the same rows, without a session to enrich from.
    return publish(wanted, entry, dshSessionRows(wanted, value, '', getDshConfigOptions), record);
  }

  // Memda POSTs /api/internal/model-registry/changed whenever the model registry or pricing
  // changed on its own; every cached and last-good answer predates that change, so all of them go.
  // An in-flight load may still finish, but its (pre-change) result is not stored (generation).
  function invalidate() {
    generation += 1;
    cache.clear();
    // Config ownership goes with it — the dropped generation's ordinals and accepted record can
    // never be reused by a later read.
    configInvocation.clear();
    configAccepted.clear();
  }

  // EXACTLY these four. `isCurrent` is the private currentness predicate; `get` never retries
  // internally — a lost generation is always the typed 409 above, for the runtime to own. `getForAgent`
  // is the session-free twin of `get`, sharing its cache/build.
  return { get, getForAgent, invalidate, isCurrent };
}

module.exports = { createLeadModelOptions, claudeModelValue, claudeCatalogRows, aliasRows, CACHE_TTL_MS, claudeEfforts, CLI_EFFORTS, dshRoutesFromFeed };
