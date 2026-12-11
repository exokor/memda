'use strict';

// packages/installer/lib/legacy-names.js — the ONE home of every value this repository must still
// recognise from an install of the FORMER product brand. The migrator (lib/migrate/) maps an old
// home's names and paths onto the names this build's code uses, and the runtime compat readers
// (packages/shared/*, packages/ctm/lib/*) accept a carried value a previous build wrote; every such
// value is built here, once, and every consumer takes it from here instead of spelling it.
//
// ── the former brand is PRIVATE DATA, never a literal in this public tree ────────────────────────
//
// The former brand must not appear in this tree in ANY form — not as a literal, not as character
// codes, not spelled out in a comment. So no old-brand value is encoded here: the module reads the
// brand ONCE, synchronously, at load, from a JSON data file kept OUTSIDE the tree, and derives every
// value below from the two letters it names. The contract is `memda-legacy-brand/1`:
//
//   { "contract": "memda-legacy-brand/1",
//     "stem": "<two or more lower-case letters>",   // the word's leading letters
//     "final": "<one lower-case letter>",           // its final letter
//     "keepSpanSources": [ { "source": "<regex source>", "flags": "g" }, ... ],
//     "repos": {                                     // OPTIONAL; every field optional
//       "oss":     "<old public repository directory name>",
//       "private": "<old private companion repository directory name>",
//       "ctmDir":  "<old CTM project directory name in the tools checkout>",
//       "agentDir": "<old agent project directory name in the tools checkout>",
//       "installerDir": "<old installer project directory name in the tools checkout>" } }
//
// The bare old word is `stem + final` (lower case). The `repos` block names the old repository and
// tools-checkout directory spellings that are NOT a function of the brand word (the tools checkout
// named its CTM project something the brand letters cannot reproduce), so they too come only from
// this file: an absent field falls back to the brand-derived spelling where one exists (`<word>-oss`,
// `<word>-private`, the hyphenated word, `create-<word>`) and to "no such directory" (`ctmDir`) where
// none does. Location: `$MEMDA_LEGACY_BRAND_FILE` when set,
// else `<os.homedir()>/.memda/overlays/personal/legacy-brand.json` (the personal overlay layer). A public user never has an old install, so the file
// is normally absent: then `available` is false, every legacy string is null, every list/object is
// empty (frozen) and every legacy matcher matches nothing. The maintainer's own machines carry the
// file, and a migrated owner keeps the one their install wrote, so the values stay byte-for-byte the
// ones the migrator and the compat readers already carried.
//
// A file that is present but unreadable, not JSON, of the wrong contract, or whose `stem`/`final` are
// malformed yields the same empty shape with `available:false` and `loadError` set — never a throw at
// module load, because the CTM and Memda servers require consumers of this module.
//
// ── the twelve spellings, in the migrator's order ───────────────────────────────────────────────
//
// The export's rename vocabulary (tools/oss-sync/lib/transform.js renameText in the tools tree;
// the release residue scan reads it back from this repo through brand.js `LEGACY.spellings`). The
// list is position-aligned with the destination family's own list (`OTHER_FAMILY_SPELLINGS`), so
// `spellings[i]` and `other[i]` are the same name in the two brands. Built here as the Cartesian
// product {capitalised, upper, lower} x {separator} x {case of the final letter}, in this order.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The data-file contract and its two locations (env override first, then the owner's home).
const CONTRACT = 'memda-legacy-brand/1';
const BRAND_FILE_ENV_VAR = 'MEMDA_LEGACY_BRAND_FILE';
const DEFAULT_BRAND_FILE = path.join(os.homedir(), '.memda', 'overlays', 'personal', 'legacy-brand.json');
// The never-matching regex source: a matcher built from an unavailable brand compiles to this, so it
// matches nothing rather than everything (a null word would otherwise become the literal `null`).
const NEVER_MATCHES = '(?!)';

// The oss DESTINATION family's own spellings, position-aligned with SPELLINGS below (so
// SPELLINGS[i] and OTHER_FAMILY_SPELLINGS[i] are the same name in the two brands). packages/shared/
// brand-family.js needs the other family's spelling verbatim to accept a value a peer build sent, and
// a derived copy would be this build's brand twice. No former-brand spelling appears here, so this
// list is brand-free and always present.
const OTHER_FAMILY_SPELLINGS = Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']);

// ── the retired environment variables ───────────────────────────────────────────────────────────
//
// The env names a legacy install wrote into its unit/plist/.env, read back by the migrator's env
// adoption (lib/migrate/env-adoption.js, lib/migrate/layout-source.js, lib/migrate/files/parts/
// 02-is-inside.js `retiredEnvNames`). Each row pairs the two spellings the two legacy builds used.
// The suffix list is alphabetical, exactly as brand.js published it, and the object freezes in the
// same key order. 45 rows read `<bare-caps>_<suffix>` -> `<underscore-caps>_<suffix>`; 5 read the
// other way, because those are the names a legacy install observed retired in the opposite direction.
const ENV_SUFFIXES_PLAIN_THEN_UNDERSCORE = Object.freeze([
  ['AGENT_BENCHMARK_ENABLED', false],
  ['API_TOKEN', false],
  ['BOOT_PROFILE', false],
  ['BRAIN_OWNER_WORKER_TIMEOUT_MS', false],
  ['BRAIN_READ_MAX_RESULT_BYTES', true],
  ['CHAT_TASK_EXECUTION_TIMEOUT_MS', false],
  ['DATA_DIR', false],
  ['DB_BACKEND', false],
  ['DB_PATH', false],
  ['DEDUP_EMBED_BATCH_SIZE', false],
  ['DEDUP_EMBED_MAX_MS', false],
  ['DIAGNOSTICS', false],
  ['EVENT_LOOP_MONITOR', false],
  ['HEAVY_EVAL_JOBS', false],
  ['HOST', false],
  ['INITIAL_THINK_WORKER_TIMEOUT_MS', false],
  ['PERF_LOGS', false],
  ['PLUGINS', true],
  ['PORT', false],
  ['PROCESS_INVENTORY', false],
  ['PROCESS_ROLE', false],
  ['PROVIDER', true],
  ['RESPONDER_MODE', false],
  ['RESTART_CATCHUP_MAX', false],
  ['RUNTIME_DIAGNOSTICS', false],
  ['RUNTIME_EVENT_LEDGER', false],
  ['RUNTIME_WORKER_POOL', false],
  ['RUNTIME_WORKER_POOL_SIZE', false],
  ['RUNTIME_WORKER_TIMEOUT_MS', false],
  ['SCHEDULER_SKILLS_WORKER_TIMEOUT_MS', false],
  ['SCHEDULER_STATE_FLUSH_MS', false],
  ['SCHEDULER_STATE_WORKER_TIMEOUT_MS', false],
  ['SCHEDULER_TASKS_WORKER_TIMEOUT_MS', false],
  ['SCHEDULER_WORKER_TIMEOUT_MS', false],
  ['SCRIPT_TASK_EXECUTION_TIMEOUT_MS', false],
  ['SESSION_DIR', false],
  ['SESSION_FILES', false],
  ['SESSIONS_DIR', true],
  ['SKILL_CONFIG', false],
  ['SOURCE_JSONL_MAX_LINE_CHARS', false],
  ['SOURCE_JSONL_READ_CHUNK_BYTES', false],
  ['SRC_DIR', false],
  ['TASK_EXECUTION_TIMEOUT_MS', false],
  ['TASK_STALE_RUNNING_RESET_MS', false],
  ['TASKS_CONTINUE_DELAY_MS', false],
  ['TASKS_MAINTENANCE_MIN_REMAINING_MS', false],
  ['TASKS_MAX_PER_TICK', false],
  ['TASKS_MAX_TICK_MS', false],
  ['TELEMETRY', true],
  ['THINK_BATCH_SIZE', false],
]);

// ── the MCP registry names that spell the brand ─────────────────────────────────────────────────
//
// Every name the MCP registry serves that carries a legacy spelling (packages/agent/mcp-contract.js
// MCP_TOOLS / MCP_PROMPTS and the plugin packages). The migrator rewrites these tokens, and only
// these, in migrated text (lib/migrate/files.js, the MCP tool-token class); a name without a
// brand spelling (search_memories, hub_exec, ...) is the same in both brands and deliberately absent.
// Sorted, exactly as the registry publishes them. The bare `ask_` name is the one that does not start
// with the `<brand>_` prefix.
const MCP_ASK_NAME_SUFFIX = 'ask_';
const MCP_TOOL_SUFFIXES = Object.freeze([
  'checkpoint_review',
  'claim_state',
  'code_owner',
  'coding_resume',
  'context_hint',
  'context_pack',
  'ctm_context',
  'ctm_remote_access_status',
  'delegate_implementation',
  'diary_read',
  'diary_write',
  'fact',
  'get_session',
  'github_accounts',
  'github_read',
  'github_search',
  'imessage_list_chats',
  'imessage_read_chat',
  'imessage_search',
  'landing_conflicts',
  'landing_owner_merge',
  'landing_status',
  'landing_submit',
  'landing_wait',
  'list_sources',
  'list_worker_routes',
  'live_capabilities',
  'lookup_context',
  'mail_read',
  'mail_search',
  'memory_read',
  'memory_recall',
  'memory_record',
  'memory_routing',
  'memory_status',
  'owner_ask_status',
  'owner_presence',
  'owner_question_close',
  'owner_question_open',
  'owner_questions',
  'postflight_check',
  'program_adopt',
  'program_batch_close',
  'program_batch_status',
  'program_board',
  'program_end',
  'program_followup',
  'program_grant_check',
  'program_grant_consume',
  'program_grant_request',
  'program_grant_revoke',
  'program_handin',
  'program_lane_answer',
  'program_lane_approval',
  'program_lane_create',
  'program_lane_denial',
  'program_lane_end',
  'program_lane_hub_access',
  'program_lane_key',
  'program_lane_message',
  'program_lane_model',
  'program_lane_resume',
  'program_lane_suggestion',
  'program_publication_hold',
  'program_report',
  'program_ruling_add',
  'program_ruling_revoke',
  'program_staffing_set',
  'program_start',
  'program_trial',
  'program_unwatch',
  'program_usage_limit',
  'program_watch',
  'reconnect',
  'resume_worker',
  'route_query',
  'routing_rule',
  'search_sessions',
  'session_ask',
  'session_ask_wait',
  'session_asks',
  'session_reply',
  'slack_read_permalink',
  'slack_read_thread',
  'slack_search',
  'stop_worker',
  'user_profile',
  'voice_day',
  'voice_label_speaker',
  'voice_people',
  'voice_read_conversation',
  'voice_search',
  'voice_status',
  'worker_status',
  'worker_wait',
  'writing_check',
  'writing_pack',
  'writing_record',
  'writing_rule',
]);

// The MCP names each bundled plugin contributes, keyed by the plugin's own id (its in-tree directory
// name). Every name here is ALSO in MCP_TOOL_NAMES: the migrator keeps rewriting them either way,
// because an owner's client config can name a tool whose plugin this tree does not ship. Presence is
// the tree's business (tools/migrate-mcp-token-registry.test.js drops an absent plugin's names).
const PLUGIN_MCP_TOOL_SUFFIXES = Object.freeze({
  voice: Object.freeze([
    'voice_day',
    'voice_label_speaker',
    'voice_people',
    'voice_read_conversation',
    'voice_search',
    'voice_status',
  ]),
  'code-owner': Object.freeze([
    'code_owner',
  ]),
});

// ── the retired env / MCP / tools-layout names, built from the bare word ────────────────────────
//
// `envName` / `toolName` mirror brand.js's own builders; `legacy()` returns the full table brand.js
// publishes as LEGACY, in this exact key order (tests/legacy-names.test.js pins it).

/** One env name in the requested spelling. `plain` = the bare-caps prefix, otherwise the
 *  underscore-separated caps prefix; both built from the bare word, never spelled. */
function makeEnvName({ bareUpper, bareUpperUnder }) {
  return (suffix, plain) => `${plain ? bareUpper : bareUpperUnder}_${suffix}`;
}

/** A registry tool name from its suffix (`<brand>_<suffix>`), built from the bare word. */
function makeToolName({ bareLower }) {
  return (suffix) => `${bareLower}_${suffix}`;
}

/** A literal text fragment, escaped so it can be embedded in a RegExp source. */
function escapeRegExpSource(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Build every value the module publishes from the data file's two letters, keep-span sources and
 *  repository block. */
function buildFromBrand({ stem, final, keepSpanSources, repos }) {
  const stemLower = stem;
  const stemCap = stem[0].toUpperCase() + stem.slice(1);
  const stemUpper = stem.toUpperCase();
  const finalLower = final;
  const finalUpper = final.toUpperCase();

  // The bare word in each casing, the hyphenated lower-case form, and the capitalised hyphen form.
  const bareLower = stemLower + finalLower;
  const bareUpper = stemUpper + finalUpper;
  const bareUpperUnder = `${stemUpper}_${finalUpper}`;
  const dashLower = `${stemLower}-${finalLower}`;
  const capHyphenUpper = `${stemCap}-${finalUpper}`;

  // The twelve spellings the export's rename rewrites, in its own order (the longer spelling of each
  // case first). MUST STAY as a list of the twelve: the release residue scan reads it back out of
  // brand.js by requirement and matches the tree against it, and the migrator maps from it positionally.
  const SPELLINGS = Object.freeze([
    capHyphenUpper, // capitalised, hyphen, upper-case final letter
    `${stemCap}-${finalLower}`, // capitalised, hyphen, lower-case final letter
    `${stemCap}_${finalUpper}`, // capitalised, underscore, upper-case final letter
    `${stemCap}${finalUpper}`, // capitalised, no separator, upper-case final letter
    `${stemCap}${finalLower}`, // capitalised, no separator, lower-case final letter
    `${stemUpper}-${finalUpper}`, // upper-case, hyphen separator
    bareUpperUnder, // upper-case, underscore separator
    bareUpper, // upper-case, no separator
    dashLower, // lower-case, hyphen separator
    `${stemLower}_${finalLower}`, // lower-case, underscore separator
    `${stemLower}${finalUpper}`, // lower-case, no separator, upper-case final letter
    bareLower, // lower-case, no separator
  ]);

  const envName = makeEnvName({ bareUpper, bareUpperUnder });
  const toolName = makeToolName({ bareLower });

  // the retired env table itself, in brand.js's own key order.
  const RETIRED_ENV_NAMES = Object.freeze(Object.fromEntries(
    ENV_SUFFIXES_PLAIN_THEN_UNDERSCORE.map(([suffix, underscoreIsKey]) => (underscoreIsKey
      ? [envName(suffix, false), envName(suffix, true)]
      : [envName(suffix, true), envName(suffix, false)])),
  ));

  const MCP_TOOL_NAMES = Object.freeze([
    `${MCP_ASK_NAME_SUFFIX}${bareLower}`,
    ...MCP_TOOL_SUFFIXES.map(toolName),
  ]);

  const PLUGIN_MCP_TOOL_NAMES = Object.freeze(Object.fromEntries(
    Object.entries(PLUGIN_MCP_TOOL_SUFFIXES).map(([id, suffixes]) => [id, Object.freeze(suffixes.map(toolName))]),
  ));

  // ── the relay origins a legacy install persisted ──────────────────────────────────────────────
  //
  // The default relay origins a legacy build wrote into `ctm_remote_instances.relay_url` /
  // `.mobile_url` (packages/ctm/lib/remote-relay-store.js): the rev-1 hosted pair and the self-hosted
  // tenant origin. lib/migrate/maps.js rewrites exactly these to '' (the relay is plugin
  // configuration, not core); any other, custom URL is copied verbatim. Built from the bare word so a
  // renamed origin would still match the row an old install left behind, under the reserved `.invalid`
  // domain (RFC 2606): the subdomain shapes are enough to recognise the defaults, and a legacy host's
  // real registrable domain is not this tree's to disclose.
  const RELAY_ORIGINS = Object.freeze([
    `https://r.${bareLower}.invalid`,
    `https://relay.${bareLower}.invalid`,
    `https://m.${bareLower}.invalid`,
  ]);

  // ── the old repository / tools-layout directory names ─────────────────────────────────────────
  //
  // The names the tools checkout used before the export moved the projects under packages/*. Unlike
  // the brand-derived values above, the tools CTM directory name is NOT a function of the brand word,
  // so it comes only from the data file's `repos` block (`repos.ctmDir`); when the file names none,
  // there is simply no such directory to probe (a public tree has no old checkout). The brand-derived
  // spellings in the block are read from the file too when it names them, and derived from the word
  // when it does not, so the values are byte-for-byte the ones the tools checkout and the migrator
  // already carried. packages/shared/repo-root.js probes for the agent/installer names, and
  // packages/ctm/lib/landing/train-log-parser.js and quarantine-identity.js canonicalise paths that
  // name them.
  const repoField = (name) => (repos && typeof repos === 'object' && typeof repos[name] === 'string' && repos[name] ? repos[name] : null);
  const REPO_NAMES = Object.freeze({
    oss: repoField('oss') || `${bareLower}-oss`, // the old public repository directory
    private: repoField('private') || `${bareLower}-private`, // the old private companion repository directory
  });
  const TOOLS_LAYOUT = Object.freeze({
    agentDir: repoField('agentDir') || dashLower, // the agent project directory
    installerDir: repoField('installerDir') || `create-${bareLower}`, // the installer project directory
    ctmDir: repoField('ctmDir'), // the CTM project directory, when the data file names one (else null)
  });

  // ── the compat readers' carried values ────────────────────────────────────────────────────────
  //
  // The session id prefix and the transcript record data a carried `.jsonl` / kv key keeps (the
  // migrator never rewrites a session id or transcript bytes; packages/shared/session-id.js,
  // packages/shared/transcript-record-type.js). The runtime readers accept BOTH the current and this
  // legacy spelling, so the values must stay recognised after the rename.
  const IDENTITY_PREFIX = `${bareLower}-`; // e.g. the `<prefix><uuid>` session-id shape
  const TRANSCRIPT_PART_TYPE = `${bareLower}_part`; // a transcript part record's `type`
  const TRANSCRIPT_PROVIDER = bareLower; // a transcript record's `provider` value

  // ── the KEEP spans the migrator holds out of the value maps ───────────────────────────────────
  //
  // lib/migrate/maps.js's KEEP list (and lib/migrate/verify.js's twin) holds these spans out of the
  // rename. The two the runtime readers need on their own (the dev session id a session was minted
  // under, and the two bare repository names, an allowed exception) are DERIVED here from the bare
  // word, so the value map and the repository-name vocabulary cannot drift; they come FIRST, because
  // the dev-session-id span must be tried before the bare repo-name span that would otherwise match
  // its prefix. The data file's own `keepSpanSources` follow, in the file's order — the migrator
  // replaces in this order, so ORDER is load-bearing.
  const DEV_SESSION_ID_SOURCE = `${REPO_NAMES.oss}-run`;
  const REPO_NAME_SOURCE = `\\b(?:${escapeRegExpSource(REPO_NAMES.oss)}|${escapeRegExpSource(REPO_NAMES.private)})\\b`;
  const KEEP_SPAN_SOURCES = Object.freeze([
    Object.freeze({ source: DEV_SESSION_ID_SOURCE, flags: 'g' }),
    Object.freeze({ source: REPO_NAME_SOURCE, flags: 'g' }),
    ...(Array.isArray(keepSpanSources) ? keepSpanSources : []).map(({ source, flags }) => Object.freeze({ source, flags })),
  ]);

  // ── the full legacy table ─────────────────────────────────────────────────────────────────────
  //
  // The object brand.js publishes as LEGACY. Byte-for-byte the values brand.js held verbatim before
  // this module existed (tests/legacy-names.test.js pins it). Kept in this exact key order.
  const legacy = Object.freeze({
    retiredEnvNames: RETIRED_ENV_NAMES,
    homeDirName: `.${bareLower}`, // the install home the guard protects (lib/layout.js)
    spellings: SPELLINGS,
    ossBrandSpellings: OTHER_FAMILY_SPELLINGS,
    brainDbFile: `${dashLower}-brain.db`,
    brainIdentityFile: `${dashLower}-brain-identity.json`,
    brainDataDirEnv: envName('DATA_DIR', false), // the name the legacy server reads for its brain dir
    identityPrefix: IDENTITY_PREFIX, // the session-id prefix a carried id keeps
    // the `agentKind` enum a legacy session_meta transcript record carries, older spelling first
    sessionAgentKinds: Object.freeze([
      `${bareLower}-coding`,
      `${bareLower}-chat`,
      `${dashLower}-coding`,
      `${dashLower}-chat`,
    ]),
    generatedSessionTitle: `${capHyphenUpper} session`, // the title CTM writes for an unnamed session
    stateDirId: bareLower, // the dev-tooling state/cache directory id
    projectEntryLabel: `__${bareLower}__`, // the synthetic project-entry label in a legacy transcript
    routingMarkers: Object.freeze([
      `<!-- ${dashLower}-memory-routing:start -->`, // packages/agent/lib/mcp-integration.js
      `<!-- ${dashLower}-memory-routing:end -->`,
    ]),
    serviceLabel: `com.${bareLower}.server`, // the legacy launchd/systemd server job
    hotkeyLabel: 'com.ctm.hotkey', // no brand spelling; carried for completeness
    hotkeyBundleId: `com.${bareLower}.ctm.hotkey`, // the legacy hotkey bundle id
    relayClientLabel: 'local.ctm-relay-client', // no brand spelling; carried for completeness
    serviceUnit: 'ctm.service', // no brand spelling; the linux systemd unit a legacy install used
    checkoutServiceUnit: `${bareLower}.service`, // the systemd unit THIS build installs
    dataDirEnvKeys: Object.freeze(['CTM_DATA_DIR', envName('DATA_DIR', false)]),
    ownsProcessEnvKeys: Object.freeze([
      'CTM_PORT',
      envName('PORT', false),
      envName('SESSIONS_DIR', false),
      envName('MCP_GATEWAY_ADMIN_TOKEN_FILE', false),
      'CTM_INSTANCE_ID',
      'CTM_INSTANCE_TAG',
    ]),
    binDirName: 'bin', // no brand spelling; carried for completeness
    slackTokenFileName: `${dashLower}-slack-token.json`,
    mcpTokensDirName: `${dashLower}-mcp-tokens`,
    mcpServerName: dashLower, // packages/agent/mcp-protocol-contract.js SERVER_INFO.name
    pluginManifestKey: bareLower, // the package.json key a plugin declares itself under
    pluginsManifestName: `${bareLower}-plugins.json`, // the installed-plugins manifest name
    mcpToolNames: MCP_TOOL_NAMES,
    pluginMcpToolNames: PLUGIN_MCP_TOOL_NAMES,
  });

  return {
    available: true,
    loadError: null,
    SPELLINGS,
    OTHER_FAMILY_SPELLINGS,
    BARE_WORD: bareLower,
    RETIRED_ENV_NAMES,
    MCP_TOOL_NAMES,
    RELAY_ORIGINS,
    REPO_NAMES,
    TOOLS_LAYOUT,
    IDENTITY_PREFIX,
    TRANSCRIPT_PART_TYPE,
    TRANSCRIPT_PROVIDER,
    DEV_SESSION_ID_SOURCE,
    REPO_NAME_SOURCE,
    KEEP_SPAN_SOURCES,
    envName,
    toolName,
    legacy,
  };
}

// The EMPTY shape: the same export NAMES and the same `legacy` KEYS, every value null/empty/frozen.
// Every string a consumer might paste into a matcher is either null (checked before use) or the
// never-matching `(?!)`; every list/object is empty and frozen. This is what a public tree — one with
// no legacy brand data file — publishes, and it must load without throwing everywhere (the CTM and
// Memda servers require consumers of this module).
function buildEmpty(loadError) {
  const envName = () => null;
  const toolName = () => null;
  const legacy = Object.freeze({
    retiredEnvNames: Object.freeze({}),
    homeDirName: null,
    spellings: Object.freeze([]),
    ossBrandSpellings: OTHER_FAMILY_SPELLINGS,
    brainDbFile: null,
    brainIdentityFile: null,
    brainDataDirEnv: null,
    identityPrefix: null,
    sessionAgentKinds: Object.freeze([]),
    generatedSessionTitle: null,
    stateDirId: null,
    projectEntryLabel: null,
    routingMarkers: Object.freeze([]),
    serviceLabel: null,
    hotkeyLabel: null,
    hotkeyBundleId: null,
    relayClientLabel: null,
    serviceUnit: null,
    checkoutServiceUnit: null,
    dataDirEnvKeys: Object.freeze([]),
    ownsProcessEnvKeys: Object.freeze([]),
    binDirName: null,
    slackTokenFileName: null,
    mcpTokensDirName: null,
    mcpServerName: null,
    pluginManifestKey: null,
    pluginsManifestName: null,
    mcpToolNames: Object.freeze([]),
    pluginMcpToolNames: Object.freeze({}),
  });
  return {
    available: false,
    loadError: loadError === undefined ? null : loadError,
    SPELLINGS: Object.freeze([]),
    // The destination family's list is brand-free and does not depend on the legacy brand, so it stays
    // present here too (the same constant `legacy.ossBrandSpellings` below carries).
    OTHER_FAMILY_SPELLINGS,
    BARE_WORD: null,
    RETIRED_ENV_NAMES: Object.freeze({}),
    MCP_TOOL_NAMES: Object.freeze([]),
    RELAY_ORIGINS: Object.freeze([]),
    REPO_NAMES: Object.freeze({}),
    TOOLS_LAYOUT: Object.freeze({}),
    IDENTITY_PREFIX: null,
    TRANSCRIPT_PART_TYPE: null,
    TRANSCRIPT_PROVIDER: null,
    DEV_SESSION_ID_SOURCE: NEVER_MATCHES,
    REPO_NAME_SOURCE: NEVER_MATCHES,
    KEEP_SPAN_SOURCES: Object.freeze([]),
    envName,
    toolName,
    legacy,
  };
}

// The module-level EMPTY shape, exported so a consumer whose guarded require of THIS module fails can
// fall back to it without decoding any letters of its own.
const EMPTY_LEGACY = Object.freeze(buildEmpty(null));

/**
 * Read and validate the private brand data file ONCE, synchronously. Returns `{ data, loadError }`:
 * `data` is `{ stem, final, keepSpanSources }` on success, else null; `loadError` is null for an
 * absent file, and a short reason for one that is present but unusable.
 */
function readBrandFile() {
  const file = process.env[BRAND_FILE_ENV_VAR] ? String(process.env[BRAND_FILE_ENV_VAR]) : DEFAULT_BRAND_FILE;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { data: null, loadError: null }; // absent: the normal public case
    const reason = (error && error.code) || (error && error.message) || 'unreadable';
    return { data: null, loadError: `could not read the legacy brand file (${reason})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { data: null, loadError: 'the legacy brand file is not valid JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { data: null, loadError: 'the legacy brand file must hold a JSON object' };
  }
  if (parsed.contract !== CONTRACT) {
    return { data: null, loadError: `the legacy brand file declares an unsupported contract ${JSON.stringify(parsed.contract)} (expected ${CONTRACT})` };
  }
  if (typeof parsed.stem !== 'string' || !/^[a-z]{2,}$/.test(parsed.stem)) {
    return { data: null, loadError: 'the legacy brand file "stem" must match ^[a-z]{2,}$' };
  }
  if (typeof parsed.final !== 'string' || !/^[a-z]$/.test(parsed.final)) {
    return { data: null, loadError: 'the legacy brand file "final" must match ^[a-z]$' };
  }
  const keepSpanSources = [];
  if (parsed.keepSpanSources !== undefined) {
    if (!Array.isArray(parsed.keepSpanSources)) {
      return { data: null, loadError: 'the legacy brand file "keepSpanSources" must be an array' };
    }
    for (const entry of parsed.keepSpanSources) {
      if (!entry || typeof entry !== 'object' || typeof entry.source !== 'string' || !entry.source) continue;
      keepSpanSources.push({ source: entry.source, flags: typeof entry.flags === 'string' && entry.flags ? entry.flags : 'g' });
    }
  }
  // The optional `repos` block names the old repository / tools-directory spellings that are not a
  // function of the brand word. A malformed block is ignored (the brand-derived fallbacks stand),
  // never a load failure: only the fields the migrator can actually use are kept.
  let repos = null;
  if (parsed.repos !== undefined && parsed.repos !== null) {
    if (typeof parsed.repos !== 'object' || Array.isArray(parsed.repos)) {
      return { data: null, loadError: 'the legacy brand file "repos" must be a JSON object' };
    }
    repos = {};
    for (const field of ['oss', 'private', 'ctmDir', 'agentDir', 'installerDir']) {
      if (typeof parsed.repos[field] === 'string' && parsed.repos[field]) repos[field] = parsed.repos[field];
    }
  }
  return { data: { stem: parsed.stem, final: parsed.final, keepSpanSources, repos }, loadError: null };
}

const { data: BRAND_DATA, loadError: BRAND_LOAD_ERROR } = readBrandFile();

module.exports = BRAND_DATA ? buildFromBrand(BRAND_DATA) : buildEmpty(BRAND_LOAD_ERROR);
module.exports.EMPTY_LEGACY = EMPTY_LEGACY;
module.exports.BRAND_FILE_ENV_VAR = BRAND_FILE_ENV_VAR;
module.exports.CONTRACT = CONTRACT;
