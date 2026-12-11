// @a4-section setup/1-is-gws-installed -- moved verbatim from ../setup.js (V lines 1225-1740) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
const __dirname = srv.$dirname;
const __filename = srv.$filename;
let HOME, REQUIRED_APIS, _activeProfile, _detectHelpersBinary, _detectHelpersConfigDir, _pathExists, _profileById,
  _profileCredentialsFile, _sameGoogleEmail, _selectProfileForAccount, ensureDir, ensurePrivateDir,
  execFileSync, fetchAuthenticatedEmail, fs, getClientCredentials, getCredentials, getGwsBinary, getGwsEnv,
  getGwsProfiles, getProjectNumber, httpsRequest, listAccounts, path, profileToDetectedConfig, resolveGwsPaths,
  runOAuthFlow, saveAccountCredentials, switchAccount, writeGwsStateDirSidecar, writeTokenFile0600;
srv.$mirrors({
  HOME: (v) => { HOME = v; }, REQUIRED_APIS: (v) => { REQUIRED_APIS = v; },
  _activeProfile: (v) => { _activeProfile = v; }, _detectHelpersBinary: (v) => { _detectHelpersBinary = v; },
  _detectHelpersConfigDir: (v) => { _detectHelpersConfigDir = v; }, _pathExists: (v) => { _pathExists = v; },
  _profileById: (v) => { _profileById = v; }, _profileCredentialsFile: (v) => { _profileCredentialsFile = v; },
  _sameGoogleEmail: (v) => { _sameGoogleEmail = v; },
  _selectProfileForAccount: (v) => { _selectProfileForAccount = v; }, ensureDir: (v) => { ensureDir = v; },
  ensurePrivateDir: (v) => { ensurePrivateDir = v; }, execFileSync: (v) => { execFileSync = v; },
  fetchAuthenticatedEmail: (v) => { fetchAuthenticatedEmail = v; }, fs: (v) => { fs = v; },
  getClientCredentials: (v) => { getClientCredentials = v; }, getCredentials: (v) => { getCredentials = v; },
  getGwsBinary: (v) => { getGwsBinary = v; }, getGwsEnv: (v) => { getGwsEnv = v; },
  getGwsProfiles: (v) => { getGwsProfiles = v; }, getProjectNumber: (v) => { getProjectNumber = v; },
  httpsRequest: (v) => { httpsRequest = v; }, listAccounts: (v) => { listAccounts = v; },
  path: (v) => { path = v; }, profileToDetectedConfig: (v) => { profileToDetectedConfig = v; },
  resolveGwsPaths: (v) => { resolveGwsPaths = v; }, runOAuthFlow: (v) => { runOAuthFlow = v; },
  saveAccountCredentials: (v) => { saveAccountCredentials = v; }, switchAccount: (v) => { switchAccount = v; },
  writeGwsStateDirSidecar: (v) => { writeGwsStateDirSidecar = v; },
  writeTokenFile0600: (v) => { writeTokenFile0600 = v; },
});
// @a4-prelude-end

// ── GWS Install Check ─────────────────────────────────────────────────

function isGwsInstalled(profileId) {
  try {
    execFileSync(getGwsBinary(profileId), ['--version'], { stdio: 'pipe', timeout: 10000, env: getGwsEnv(profileId) });
    return true;
  } catch { return false; }
}

function installGws(profileId) {
  const profile = _profileById(profileId);
  if (profile.source !== 'system' && profile.binary && profile.binary !== 'gws') {
    console.log('[gws-setup] Using helper gws binary (' + profile.binary + ')');
    return;
  }
  // Skip if a plugin-shipped binary is already available — installing the
  // generic npm package would shadow the IT-approved one on PATH.
  if (!profileId && _detectHelpersBinary()) {
    console.log('[gws-setup] Using plugin-shipped gws binary (' + _detectHelpersBinary() + ')');
    return;
  }
  console.log('[gws-setup] Installing gws CLI via npm...');
  execFileSync('npm', ['install', '-g', '@googleworkspace/cli'], { stdio: 'inherit', timeout: 120000 });
}

// Diagnostic info for the UI — shows which binary/config is active and
// whether the active client is a known corporate-approved one.
function getDetectedConfig() {
  const active = _activeProfile();
  return {
    ...profileToDetectedConfig(active, getClientCredentials(active)),
    helpersAvailable: !!_detectHelpersBinary() && !!_detectHelpersConfigDir(),
    profiles: getGwsProfiles().map((profile) => ({
      id: profile.id,
      label: profile.label,
      source: profile.source,
      binary: profile.binary,
      configDir: profile.configDir,
      hasClientSecret: profile.hasClientSecret,
      clientId: profile.clientId,
      projectId: profile.projectId,
      isCorporate: profile.isCorporate,
      oauthClient: profile.oauthClient,
      purpose: profile.purpose || null,
      suggestedDomains: profile.suggestedDomains || [],
      userConfigured: !!profile.userConfigured,
      active: profile.id === active.id,
    })),
  };
}

// ── API Enablement ────────────────────────────────────────────────────

function getApiEnableUrls(projectNumber) {
  return REQUIRED_APIS.map(api => ({
    ...api,
    url: `https://console.developers.google.com/apis/api/${api.id}/overview?project=${projectNumber}`,
  }));
}

function openApiEnablePages(projectNumber) {
  const apis = getApiEnableUrls(projectNumber);
  console.log('\nEnable these APIs in your GCP project:\n');
  for (const api of apis) {
    console.log(`  ${api.name}: ${api.url}`);
  }
  if (process.platform === 'darwin') {
    for (const api of apis) {
      try { execFileSync('open', [api.url], { timeout: 5000 }); } catch { /* expected: open of one API-enable console URL — the launcher is missing or exceeds the 5s timeout; every URL was already printed above for the user to open manually */ }
    }
  }
}

async function testApis(accessToken, opts = {}) {
  const tests = [
    { name: 'Calendar', url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1' },
    { name: 'Gmail', url: 'https://www.googleapis.com/gmail/v1/users/me/messages?maxResults=1' },
    { name: 'Drive', url: 'https://www.googleapis.com/drive/v3/files?pageSize=1' },
    { name: 'Sheets', url: 'https://sheets.googleapis.com/v4/spreadsheets/nonexistent' },
    { name: 'Docs', url: 'https://docs.googleapis.com/v1/documents/nonexistent' },
    { name: 'Tasks', url: 'https://www.googleapis.com/tasks/v1/users/@me/lists?maxResults=1' },
  ];

  return Promise.all(tests.map(async (test) => {
    try {
      const request = opts.httpsRequest || httpsRequest;
      const resp = await request(test.url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeoutMs: 2500,
      });
      const body = String(resp.body || '');
      const unauthorized = resp.status === 401 || resp.status === 403;
      const notEnabled = body.includes('accessNotConfigured') || body.includes('SERVICE_DISABLED');
      return { name: test.name, enabled: !unauthorized && !notEnabled, status: resp.status };
    } catch (err) {
      return { name: test.name, enabled: false, error: err.message };
    }
  }));
}

// ── Main Setup Flow ───────────────────────────────────────────────────

async function setupGws(opts = {}) {
  const account = opts.account || null;
  const profile = _selectProfileForAccount(account, opts.profileId);

  if (!isGwsInstalled(profile.id)) {
    console.log('[gws-setup] gws CLI not found. Installing...');
    installGws(profile.id);
  } else {
    const version = execFileSync(getGwsBinary(profile.id), ['--version'], {
      encoding: 'utf8',
      env: getGwsEnv(profile.id),
    }).trim();
    console.log(`[gws-setup] gws CLI found (${profile.label}): ${version}`);
  }

  const client = getClientCredentials(profile);
  if (!client) {
    console.error('[gws-setup] No OAuth client credentials found.');
    console.error(`[gws-setup] Place client_secret.json in ${profile.configDir}/ or set env vars.`);
    return { success: false, error: 'no_client_credentials' };
  }
  console.log(`[gws-setup] OAuth client (${profile.label}): ${client.clientId.slice(0, 12)}...`);

  console.log(`[gws-setup] Starting OAuth flow${account ? ` for ${account}` : ''}...`);
  let tokens;
  try {
    const oauthFlow = opts.runOAuthFlow || runOAuthFlow;
    tokens = await oauthFlow(client.clientId, client.clientSecret, {
      loginHint: account || undefined,
      profileId: profile.id,
      flowId: opts.flowId || undefined,
      returnUrl: opts.returnUrl || undefined,
      getAuthFlowStatus: opts.getAuthFlowStatus || undefined,
    });
  } catch (err) {
    return {
      success: false,
      code: err && err.code ? err.code : 'unknown',
      error: err && err.message ? err.message : 'Google OAuth failed',
      userMessage: err && err.userMessage ? err.userMessage : (err && err.message ? err.message : 'Google OAuth failed'),
      recovery: err && err.recovery ? err.recovery : 'show_byo_and_helper_options',
      rawError: err && err.rawError ? err.rawError : null,
    };
  }
  console.log(`[gws-setup] Got tokens. Scopes: ${tokens.scope}`);
  if (!tokens.access_token) {
    return { success: false, error: 'oauth_failed: Google did not return an access token' };
  }
  if (!tokens.refresh_token) {
    return {
      success: false,
      error: 'offline_token_missing: Google did not return a refresh token. Reconnect and approve offline access so Memda can sync while you are away.',
    };
  }

  let authenticatedEmail = null;
  try {
    const fetchEmail = opts.fetchAuthenticatedEmail || fetchAuthenticatedEmail;
    authenticatedEmail = await fetchEmail(tokens.access_token);
    console.log(`[gws-setup] Authenticated as: ${authenticatedEmail}`);
  } catch (err) {
    if (account) {
      return { success: false, error: `account_verification_failed: ${err.message}` };
    }
    console.warn(`[gws-setup] Could not verify Google account email: ${err.message}`);
  }

  if (account && authenticatedEmail && !_sameGoogleEmail(account, authenticatedEmail)) {
    return {
      success: false,
      code: 'account_mismatch',
      error: `account_mismatch: signed in as ${authenticatedEmail}, but this reconnect is for ${account}. Choose ${account} in Google sign-in or add ${authenticatedEmail} as a separate account.`,
      email: authenticatedEmail,
      expectedEmail: account,
      profileId: profile.id,
    };
  }

  const email = account || authenticatedEmail || 'default';
  const finalProfile = _selectProfileForAccount(email, profile.id);
  const creds = saveAccountCredentials(email, tokens, client.clientId, client.clientSecret, finalProfile);
  ensurePrivateDir(finalProfile.configDir);
  writeTokenFile0600(_profileCredentialsFile(finalProfile), creds);
  console.log(`[gws-setup] Credentials saved for ${email} (${finalProfile.label})`);

  console.log('[gws-setup] Testing API access...');
  const apiTestFn = opts.testApis || testApis;
  const apiResults = await apiTestFn(tokens.access_token);
  const allEnabled = apiResults.every(r => r.enabled);

  for (const r of apiResults) {
    console.log(`  ${r.enabled ? 'OK' : 'DISABLED'} ${r.name}`);
  }

  if (!allEnabled) {
    const projectNumber = getProjectNumber(client.clientId);
    if (projectNumber) {
      console.log('\n[gws-setup] Some APIs are not enabled. Opening GCP Console...');
      openApiEnablePages(projectNumber);
    }
  }

  return {
    success: true,
    email,
    profileId: finalProfile.id,
    profileLabel: finalProfile.label,
    profileSource: finalProfile.source,
    apisEnabled: apiResults,
    allApisEnabled: allEnabled,
  };
}

// ── CLI ───────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--status')) {
    const installed = isGwsInstalled();
    const client = getClientCredentials();
    const accounts = listAccounts();
    console.log(JSON.stringify({
      installed,
      hasClient: !!client,
      accounts,
      detectedConfig: getDetectedConfig(),
      profiles: getGwsProfiles(),
    }, null, 2));
    return;
  }

  if (args.includes('--list')) {
    const accounts = listAccounts();
    if (accounts.length === 0) { console.log('No accounts configured. Run: node setup.js'); return; }
    for (const a of accounts) console.log(`${a.active ? '* ' : '  '}${a.email}`);
    return;
  }

  if (args.includes('--switch')) {
    const idx = args.indexOf('--switch');
    const email = args[idx + 1];
    if (!email) { console.error('Usage: --switch <email>'); process.exit(1); }
    switchAccount(email);
    console.log(`Switched active account to ${email}`);
    return;
  }

  if (args.includes('--enable-apis')) {
    const profile = _activeProfile();
    const client = getClientCredentials(profile);
    if (!client) { console.error('No client credentials found'); process.exit(1); }
    const projectNumber = getProjectNumber(client.clientId);
    if (!projectNumber) { console.error('Cannot determine project number'); process.exit(1); }
    openApiEnablePages(projectNumber);
    return;
  }

  if (args.includes('--print-token')) {
    // Used by the gws router wrapper: refresh (if needed) and print a usable access
    // token for an account, so `gws` can run via GOOGLE_WORKSPACE_CLI_TOKEN without
    // depending on gws's own keyring (which can be stale/cleared).
    const idx = args.indexOf('--print-token');
    const email = args[idx + 1];
    if (!email) { console.error('Usage: --print-token <email>'); process.exit(1); }
    let profileId = null;
    try { const a = listAccounts().find(x => x && x.email === email); profileId = a && a.profileId; } catch { /* expected: listAccounts during --print-token — a missing or malformed accounts dir leaves profileId null so getCredentials falls back to the default profile */ }
    let creds = null;
    try { creds = await getCredentials(email, profileId ? { profileId } : {}); } catch (err) { console.error(`[gws-setup] --print-token credential load failed for ${email}: ${err?.message || err}`); }
    if (!creds || !creds.access_token) { console.error('no_usable_token'); process.exit(1); }
    process.stdout.write(JSON.stringify({ access_token: creds.access_token, expires_at: creds.expires_at || 0 }));
    return;
  }

  if (args.includes('--write-routing-map')) {
    const { file, map } = writeAccountRoutingMap();
    console.log(JSON.stringify({ wrote: file, accounts: Object.keys(map.accounts), default: map.default }, null, 2));
    return;
  }

  if (args.includes('--install-gws-router')) {
    const res = installGwsRouter();
    const mapRes = writeAccountRoutingMap();
    console.log(JSON.stringify({ router: res, map: mapRes.file }, null, 2));
    return;
  }

  const accountIdx = args.indexOf('--account');
  const account = accountIdx >= 0 ? args[accountIdx + 1] : null;
  const result = await setupGws({ account });
  if (!result.success) { console.error(`[gws-setup] Setup failed: ${result.error}`); process.exit(1); }
  console.log('\n[gws-setup] Setup complete!');
}

// ── Generic gws account router ────────────────────────────────────────
// The `gws` CLI has no native multi-account concept (only env-var routing) and
// defaults to the macOS keychain backend, which is empty when creds are file-backed.
// We publish a routing MAP (email -> configDir + keyringBackend) plus a transparent
// `gws` wrapper so connected accounts "just work" in any shell. Entirely profile-driven
// (system or any helper) — no org-specific logic.

// Where the routing files, the wrapper and (for an installer-made instance) its sidecar live. MEMDA_INSTALL_ROOT
// is the discriminator; MEMDA_DATA_DIR/CTM_DATA_DIR never move gws routing. MEMDA_GWS_STATE_DIR, when the
// wrapper hands one over, is authoritative — see packages/shared/gws-paths.js.
let GWS_PATHS; srv.$step(() => { (GWS_PATHS = resolveGwsPaths({ env: process.env, homeDir: HOME })); }, 'const');
let ROUTING_MAP_FILE; srv.$step(() => { (ROUTING_MAP_FILE = GWS_PATHS.mapFile); }, 'const');
let GWS_ROUTER_BIN; srv.$step(() => { (GWS_ROUTER_BIN = GWS_PATHS.routerBin); }, 'const');
let GWS_TOKEN_CACHE_FILE; srv.$step(() => { (GWS_TOKEN_CACHE_FILE = GWS_PATHS.tokenCacheFile); }, 'const');
const GWS_TOKEN_SKEW_SECONDS = 120;

async function prewarmGwsTokenCache(opts = {}) {
  const result = { warmed: [], skipped: [], failed: [] };
  const mapPath = opts.mapPath || ROUTING_MAP_FILE;
  const cachePath = opts.cachePath || GWS_TOKEN_CACHE_FILE;
  const minTtlSeconds = Number.isFinite(Number(opts.minTtlSeconds))
    ? Math.max(0, Number(opts.minTtlSeconds))
    : 600;
  const credentialsFor = opts.getCredentials || getCredentials;
  let routingMap;
  try { routingMap = JSON.parse(fs.readFileSync(mapPath, 'utf8')); }
  catch (error) { return result; }
  const accounts = routingMap && routingMap.accounts && typeof routingMap.accounts === 'object'
    ? routingMap.accounts
    : null;
  if (!accounts || Object.keys(accounts).length === 0) return result;

  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); }
  catch (error) { cache = {}; }
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) cache = {};
  const nowSeconds = Math.floor(Date.now() / 1000);
  for (const email of Object.keys(accounts)) {
    const entry = cache[email];
    const expiresAt = Number(entry && (entry.exp || entry.expires_at)) || 0;
    if (entry && entry.token && expiresAt - nowSeconds >= minTtlSeconds) {
      result.skipped.push(email);
      continue;
    }
    try {
      const profileId = accounts[email] && accounts[email].profileId;
      const creds = await credentialsFor(email, profileId ? { profileId } : {});
      if (!creds || !creds.access_token) throw new Error('no usable access token');
      const credentialExpiry = Number(creds.expires_at) || 0;
      cache[email] = { token: creds.access_token, exp: credentialExpiry };
      result.warmed.push(email);
    } catch (error) {
      result.failed.push({ email, reason: error && error.message ? error.message : String(error) });
    }
  }
  if (result.warmed.length > 0) {
    try {
      ensureDir(path.dirname(cachePath));
      const temporary = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(cache, null, 2), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, cachePath);
      fs.chmodSync(cachePath, 0o600);
    } catch (error) {
      for (const email of result.warmed.splice(0)) {
        result.failed.push({ email, reason: `token cache write failed: ${error.message}` });
      }
    }
  }
  return result;
}

let gwsRoutingBootRefresh = null;

function refreshGwsRoutingAtBoot(opts = {}) {
  if (gwsRoutingBootRefresh && opts.force !== true) return gwsRoutingBootRefresh;
  const install = opts.installGwsRouter || installGwsRouter;
  const writeMap = opts.writeAccountRoutingMap || writeAccountRoutingMap;
  gwsRoutingBootRefresh = Promise.resolve().then(() => ({
    router: install(),
    map: writeMap(),
  }));
  return gwsRoutingBootRefresh;
}

function getGwsRouterStatus(opts = {}) {
  const routerPath = opts.routerPath || GWS_ROUTER_BIN;
  const sourcePath = opts.sourcePath || path.join(__dirname, 'gws-router');
  const mapPath = opts.mapPath || ROUTING_MAP_FILE;
  const cachePath = opts.cachePath || GWS_TOKEN_CACHE_FILE;
  const nowSeconds = Number.isFinite(Number(opts.nowSeconds))
    ? Number(opts.nowSeconds)
    : Math.floor(Date.now() / 1000);
  const routerInstalled = _pathExists(routerPath);
  let routerCurrent = false;
  if (routerInstalled && _pathExists(sourcePath)) {
    try { routerCurrent = fs.readFileSync(routerPath).equals(fs.readFileSync(sourcePath)); }
    catch (error) { routerCurrent = false; }
  }
  let routingMap = null;
  let tokenCacheFile = null;
  try { routingMap = JSON.parse(fs.readFileSync(mapPath, 'utf8')); }
  catch (error) { routingMap = null; }
  try { tokenCacheFile = JSON.parse(fs.readFileSync(cachePath, 'utf8')); }
  catch (error) { tokenCacheFile = null; }
  const mapAccounts = routingMap && routingMap.accounts && typeof routingMap.accounts === 'object'
    ? routingMap.accounts
    : {};
  const cacheEntries = tokenCacheFile && typeof tokenCacheFile === 'object' ? tokenCacheFile : {};
  const tokenCache = {};
  const accounts = {};
  for (const email of Object.keys(mapAccounts)) {
    const cacheEntry = cacheEntries[email];
    const expiresAt = Number(cacheEntry && (cacheEntry.exp || cacheEntry.expires_at)) || null;
    const warm = Boolean(cacheEntry && cacheEntry.token && expiresAt && expiresAt - nowSeconds > GWS_TOKEN_SKEW_SECONDS);
    tokenCache[email] = { warm, expiresAt };
    const reason = !routerInstalled
      ? 'router is not installed'
      : !routerCurrent
        ? 'router installation is out of date'
        : !warm
          ? 'token cache is cold or expired'
          : null;
    accounts[email] = { mapPresent: true, cacheWarm: warm, agentOk: !reason, reason };
  }
  return {
    routerInstalled,
    routerCurrent,
    mapPath,
    mapAccountCount: Object.keys(mapAccounts).length,
    mapDefault: routingMap && routingMap.default ? routingMap.default : null,
    tokenCache,
    accounts,
  };
}

// Detect the keyring backend a config dir actually uses, instead of assuming gws's
// default (keychain). File-backed creds live as credentials.enc / credentials.json.
function _detectKeyringBackend(configDir) {
  try {
    if (configDir && (fs.existsSync(path.join(configDir, 'credentials.enc')) ||
        fs.existsSync(path.join(configDir, 'credentials.json')))) {
      return 'file';
    }
  } catch { /* expected: existsSync/path.join on the keyring config dir — path.join throws TypeError for a non-string configDir from a malformed profile entry; null means unknown backend and the caller assumes gws's default keychain */ }
  return null;
}

function buildAccountRoutingMap() {
  const accounts = {};
  let def = null;
  let profiles = [];
  try { profiles = getGwsProfiles(); } catch { /* expected: getGwsProfiles while building the routing map — a malformed profiles JSON is already warned by _configuredProfilesFromJson and yields no profiles; accounts are then mapped without profile labels */ }
  const byId = new Map(profiles.map(p => [p.id, p]));
  let records = [];
  try { records = listAccounts(); } catch (err) { console.warn('[gws-setup] listAccounts failed while building the routing map: ' + (err?.message || err)); }
  for (const acct of records) {
    if (!acct || !acct.email) continue;
    const profile = byId.get(acct.profileId);
    const configDir = profile ? profile.configDir : null;
    if (!configDir) continue;
    const keyringBackend = (profile && profile.keyringBackend) || _detectKeyringBackend(configDir);
    accounts[acct.email] = {
      configDir,
      keyringBackend,
      profileId: acct.profileId || null,
      accountKind: acct.accountKind || null,
      domain: acct.domain || null,
    };
    if (acct.active && !def) def = acct.email;
  }
  if (!def) { const keys = Object.keys(accounts); if (keys.length) def = keys[0]; }
  return { version: 1, default: def, accounts };
}

function writeAccountRoutingMap(targetPath) {
  const file = targetPath || ROUTING_MAP_FILE;
  const built = buildAccountRoutingMap();
  // Plugin-registered CLI wrapper deny rules (shared/plugin-host
  // api.cliWrappers.addDenyPattern) ride in the map the gws router already reads.
  const wrapperDeny = require('@memda/shared/plugin-host').listCliWrapperDenyPatterns()
    .map((rule) => Object.fromEntries(Object.entries({ pathContains: rule.pathContains, siblingFile: rule.siblingFile }).filter(([, v]) => v)));
  const map = wrapperDeny.length ? { ...built, wrapperDeny } : built;
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(map, null, 2));
  // Record this checkout's setup.js path so the wrapper can lazily regenerate.
  try { fs.writeFileSync(path.join(path.dirname(file), 'gws-setup-path'), __filename); } catch (err) { console.warn('[gws-setup] could not record gws-setup-path beside the routing map: ' + (err?.message || err)); }
  return { file, map };
}

// Install the transparent `gws` wrapper (primary: ~/.memda/bin/gws; installer instance: <root>/bin/gws, plus
// the <bin>/gws.state-dir sidecar naming <root>/gws; idempotent). An existing `gws` at the destination that
// lacks the Memda marker is somebody else's file: it is left untouched (logged once per process) and gets no
// sidecar — only a wrapper we own is published with one.
const GWS_WRAPPER_MARKER = 'Generic gws account router';
let _warnedForeignGws = null;
function installGwsRouter(targetPath) {
  const paths = require('@memda/shared/gws-paths').resolveGwsPaths({ env: process.env, homeDir: HOME });
  const dest = targetPath || GWS_ROUTER_BIN;
  const src = path.join(__dirname, 'gws-router');
  try {
    const body = fs.readFileSync(src, 'utf8');
    ensureDir(path.dirname(dest));
    let existing = null;
    try { existing = fs.readFileSync(dest, 'utf8'); } catch { /* expected: readFileSync of the installed gws wrapper — ENOENT on first install; existing stays null so the wrapper body is written */ }
    if (existing !== null && !existing.includes(GWS_WRAPPER_MARKER)) {
      if (_warnedForeignGws !== dest) { _warnedForeignGws = dest; console.warn(`[gws-setup] ${dest} exists and is not Memda's gws wrapper; leaving it untouched`); }
      return { dest, installed: false, skipped: 'foreign-gws' };
    }
    if (existing !== body) fs.writeFileSync(dest, body);
    fs.chmodSync(dest, 0o755);
    // The sidecar is written only for an installer-made wrapper (and only beside the default destination):
    // the primary writes none, and its wrapper then resolves ~/.memda/data.
    if (!targetPath) writeGwsStateDirSidecar();
    return { dest, installed: true };
  } catch (err) {
    return { dest, installed: false, error: err.message };
  }
}
// @a4-epilogue-begin
srv.$provide({
  get isGwsInstalled() { return isGwsInstalled; }, get getDetectedConfig() { return getDetectedConfig; },
  get getApiEnableUrls() { return getApiEnableUrls; }, get testApis() { return testApis; },
  get setupGws() { return setupGws; }, get main() { return main; }, get GWS_PATHS() { return GWS_PATHS; },
  get ROUTING_MAP_FILE() { return ROUTING_MAP_FILE; }, get GWS_ROUTER_BIN() { return GWS_ROUTER_BIN; },
  get GWS_TOKEN_CACHE_FILE() { return GWS_TOKEN_CACHE_FILE; },
  get prewarmGwsTokenCache() { return prewarmGwsTokenCache; },
  get refreshGwsRoutingAtBoot() { return refreshGwsRoutingAtBoot; },
  get getGwsRouterStatus() { return getGwsRouterStatus; },
  get buildAccountRoutingMap() { return buildAccountRoutingMap; },
  get writeAccountRoutingMap() { return writeAccountRoutingMap; },
  get installGwsRouter() { return installGwsRouter; },
}, 'ffffffccccffffff');
}; // @a4-epilogue-end
