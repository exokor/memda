'use strict';

// The ONE place a raw setup credential is read for detection.
//
// Before this module, `apiSetupDetectKey` (GET /api/setup/detect-key) carried the whole
// detection body inline AND answered with the raw credential in its JSON (`key`,
// `gateway.custom_headers_b64`). Two browser callers only ever echoed that value straight
// back (`POST /api/setup/save` and `POST /api/setup/save-provider|test-provider`), so the
// credential round-tripped through the DOM for no reason. WP-S10b3 paid for the leak with an
// admin + loopbackOnly gate on the route; that gate is now unnecessary.
//
// The split here is what Memda's own `/api/models/detect-keys` already does:
//
//   * `detectSetupCredential(provider, deps)` reads the credential from the machine
//     (plugin credential detectors -> macOS Keychain OAuth -> shell env, per provider) and
//     returns it RAW. It is the only reader.
//   * `publicDetectionView(result)` is the wire shape for GET /api/setup/detect-key: it
//     replaces the credential with the fixed placeholder `DETECTED_CREDENTIAL_TOKEN`, adds
//     `key_masked`, and folds the masked value into `source`. No raw key, auth token or
//     header VALUE ever reaches the response.
//   * The three POST handlers recognise the placeholder on the way back in
//     (`isDetectedCredentialEcho`) and re-run `detectSetupCredential` server-side, so the
//     real value never has to leave the box.
//
// Deps are injected (the `apiSetupDetectKey` convention) so this module is testable without
// a real machine. Only `readUserShellEnv`, `hostIdentityAccessAllowed` and
// `resolveAgentCliCommand` are required; the rest fall back to a real implementation.
// `probeModel` is optional: when it is absent (the wizard handlers' seam) the detection
// still finds the credential and simply omits the informational `model`.

const os = require('node:os');
const fs = require('node:fs');
const { execFileSync: realExecFileSync, spawnSync } = require('node:child_process');

const defaultCodexPaths = require('./codex-paths');
const defaultPluginHost = require('@memda/shared/plugin-host');
// Leaf module (only a lazy require of packages/shared/plugin-host inside a function), safe to load here.
const { sanitizeSetupProviderType: defaultSanitize } = require('./setup-provider-config');

// The fixed, non-secret placeholder the browser echoes back. It carries no credential: it is
// a version tag the server uses to recognise "this is the value Detect gave me" on the way in.
const DETECTED_CREDENTIAL_TOKEN = 'ctm-detected-credential:v1';

// A key shorter than this is answered with a bare `set` rather than a partial reveal: an 8+4
// slice of a 12-character secret would print most of it.
const MASK_MIN_LENGTH = 16;

// The "no direct key" sentinel the gateway branch has always carried.
const UNUSED_AUTH_TOKEN = 'sk-ant-api03-unused';

/** `'••••' + last4`, or `'set'` when the value is short enough that the slice would leak it. No prefix:
 * a prefix names the vendor and narrows the key, and the page only needs to tell keys apart. */
function maskKey(key) {
  const text = String(key == null ? '' : key);
  if (text.length < MASK_MIN_LENGTH) return 'set';
  return '\u2022\u2022\u2022\u2022' + text.slice(-4);
}

/**
 * Parse the header NAMES out of a raw `Name: value` blob. Values are dropped here and never
 * returned, so this is the only place the raw blob is turned into anything.
 */
function headerNamesFromRaw(raw) {
  const names = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    if (name) names.push(name);
  }
  return names;
}

/** Header names for a detected gateway, decoded from its base64 raw-header blob. */
function gatewayHeaderNames(gateway) {
  if (!gateway) return [];
  if (typeof gateway.custom_headers_b64 === 'string' && gateway.custom_headers_b64) {
    let raw = '';
    try {
      raw = Buffer.from(gateway.custom_headers_b64, 'base64').toString('utf8');
    } catch {
      // HANDLE: an un-decodable blob degrades to "no names known" — never a throw, never a value.
      return [];
    }
    return headerNamesFromRaw(raw);
  }
  if (gateway.headers && typeof gateway.headers === 'object') return Object.keys(gateway.headers);
  return [];
}

/**
 * The wire shape of GET /api/setup/detect-key. `result` is a `detectSetupCredential` value.
 * The credential is replaced by `DETECTED_CREDENTIAL_TOKEN` (keys) or by the token in the
 * gateway's `auth_token` / `custom_headers_b64` slots; the caller keeps `base_url` and
 * `auth_method` so the wizard can still fill its form.
 */
function publicDetectionView(result) {
  const provider = result.provider;
  if (!result.found) {
    const miss = { found: false, provider };
    if (result.claude_code_expired) miss.claude_code_expired = true;
    if (result.hint) miss.hint = result.hint;
    if (result.codex_available !== undefined) miss.codex_available = result.codex_available;
    if (result.email !== undefined) miss.email = result.email;
    if (result.plan !== undefined) miss.plan = result.plan;
    return miss;
  }

  const hit = { found: true, provider, adoptable: true };
  if (result.model) hit.model = result.model;
  if (result.kind === 'gateway') {
    const gateway = result.gateway || {};
    hit.source = result.source;
    hit.gateway = {
      base_url: gateway.base_url,
      auth_method: gateway.auth_method === undefined ? null : gateway.auth_method,
      detector_id: gateway.detector_id === undefined ? null : gateway.detector_id,
      header_names: gatewayHeaderNames(gateway),
      auth_token: DETECTED_CREDENTIAL_TOKEN,
      custom_headers_b64: DETECTED_CREDENTIAL_TOKEN,
    };
    return hit;
  }

  Object.assign(hit, { key: DETECTED_CREDENTIAL_TOKEN }); // the fixed placeholder, never a credential
  hit.key_masked = maskKey(result.key);
  // The models page prints `source` as its status text, so the masked value rides along: the
  // user can see WHICH key was found without the value leaving the machine.
  hit.source = result.source ? `${result.source} · ${hit.key_masked}` : result.source;
  return hit;
}

/**
 * True when a request body is carrying the placeholder back (the browser echo form of
 * "adopt the detected credential"). Accepts a bare `api_key` echo or a gateway echo whose
 * `custom_headers_b64` / `auth_token` is the placeholder.
 */
function isDetectedCredentialEcho({ apiKey, gateway } = {}) {
  if (typeof apiKey === 'string' && apiKey === DETECTED_CREDENTIAL_TOKEN) return true;
  if (gateway && typeof gateway === 'object') {
    return gateway.custom_headers_b64 === DETECTED_CREDENTIAL_TOKEN
      || gateway.auth_token === DETECTED_CREDENTIAL_TOKEN;
  }
  return false;
}

/** A gateway echo is "real" (a conflict with use_detected) when its secret slots are not the placeholder. */
function isRealGatewaySupplied(gateway) {
  if (!gateway || typeof gateway !== 'object') return false;
  return !isDetectedCredentialEcho({ gateway });
}

/**
 * Resolve the credential a setup POST should act on.
 *
 * Two equivalent triggers, both meaning "use what is on this machine, not what the client sent":
 *   * `useDetected: true` — the explicit form the API documents;
 *   * the caller echoing back the placeholder (`apiKey` or a gateway secret slot equal to
 *     `DETECTED_CREDENTIAL_TOKEN`) — what the two browser pages actually do, since they copy the
 *     detect-key response straight into the next POST.
 *
 * The real value is read HERE, server-side, so it never has to travel back through the client.
 *
 * @param {{provider: string, useDetected?: boolean, apiKey?: string, gateway?: object}} request
 * @param {object} deps  `detectSetupCredential` deps.
 * @returns {Promise<{ok: true, apiKey: string, gateway: object|null}
 *   | {ok: false, status: number, body: object}>} exactly one of `apiKey` / `gateway` carries the
 *   credential; neither ever equals the placeholder.
 */
async function adoptDetectedCredential(request, deps = {}) {
  const apiKey = typeof request.apiKey === 'string' ? request.apiKey : '';
  const gateway = request.gateway && typeof request.gateway === 'object' ? request.gateway : null;
  const echoToken = isDetectedCredentialEcho({ apiKey, gateway });
  const cleanApiKey = apiKey === DETECTED_CREDENTIAL_TOKEN ? '' : apiKey;
  if (request.useDetected === true && !echoToken && (cleanApiKey !== '' || isRealGatewaySupplied(gateway))) {
    return { ok: false, status: 400, body: { error: 'use_detected_conflict' } };
  }
  if (!request.useDetected && !echoToken) return { ok: true, apiKey: cleanApiKey, gateway };
  const detected = await detectSetupCredential(request.provider, deps);
  if (!detected.found) {
    return { ok: false, status: 409, body: { error: 'detected_credential_gone', hint: detected.hint || '' } };
  }
  // `adopted: true` tells the caller the credential came from THIS machine, so it must never be
  // paired with a caller-supplied destination (lib/api/setup-wizard-handlers.js#resolveCredentialRequest).
  if (detected.kind === 'gateway') return { ok: true, adopted: true, apiKey: '', gateway: { ...detected.gateway } };
  return { ok: true, adopted: true, apiKey: detected.key, gateway: null };
}

// A credential a setup probe CREATED or fetched server-side (today: the Gemini CLI path in
// lib/api/setup-wizard-handlers.js#apiSetupDetectGeminiCli, which mints a Google API key from the
// CLI's OAuth login). The probe answers the browser with the placeholder and a mask only; the real
// value waits here, in this process's memory, for the save/test POST that echoes the placeholder.
// Never persisted, never logged; it expires after REMEMBERED_TTL_MS.
const REMEMBERED_TTL_MS = 15 * 60 * 1000;
const _remembered = new Map(); // provider -> { key, source, at }

function rememberDetectedKey(provider, key, source, now = Date.now()) {
  if (!provider || typeof key !== 'string' || !key) return;
  const name = String(provider);
  const entry = { key, source: String(source || ''), at: now };
  _remembered.set(name, entry);
  // Dropped at the TTL even when nothing ever asks again (an abandoned setup): the timer deletes only
  // THIS entry (a newer detection keeps its own), and is unref'd so it never holds the process open.
  const timer = setTimeout(() => { if (_remembered.get(name) === entry) _remembered.delete(name); }, REMEMBERED_TTL_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function takeRememberedKey(provider, now = Date.now()) {
  const entry = _remembered.get(String(provider));
  if (!entry) return null;
  if (now - entry.at > REMEMBERED_TTL_MS) { _remembered.delete(String(provider)); return null; }
  return entry;
}

function forgetRememberedKeys() { _remembered.clear(); }

/**
 * Find a provider credential on this machine. Same order and the same sources as the
 * pre-split `apiSetupDetectKey` body:
 *
 *   openai   : shell env OPENAI_API_KEY -> codex CLI login status (subscription suggestion)
 *   deepseek : shell env DEEPSEEK_API_KEY
 *   moonshot : shell env MOONSHOT_API_KEY
 *   zai      : shell env ZAI_API_KEY
 *   google   : shell env GOOGLE_API_KEY / GEMINI_API_KEY
 *   anthropic: plugin credential detectors -> macOS Keychain OAuth -> shell env ANTHROPIC_API_KEY
 *
 * @returns {Promise<object>} `{ found: true, kind: 'key'|'gateway', key?, gateway?, source, provider, model? }`
 *   or `{ found: false, provider, hint, claude_code_expired?, codex_available?, email?, plan? }`.
 */
async function detectSetupCredential(provider, deps = {}) {
  const sanitize = deps.sanitizeSetupProviderType || defaultSanitize;
  const detectProvider = sanitize(provider || 'anthropic') || 'anthropic';
  const readShellEnv = (varName) => deps.readUserShellEnv(varName, 6);
  const platform = deps.platform || process.platform;
  const configDir = deps.CONFIG_DIR;
  const hostAllowed = (fn) => (typeof deps.hostIdentityAccessAllowed === 'function'
    ? deps.hostIdentityAccessAllowed({ configDir })
    : false);
  const spawnCodex = () => spawnSync(
    deps.resolveAgentCliCommand('codex'),
    ['login', 'status'],
    { encoding: 'utf8', timeout: 8000 },
  );
  const execFileSync = deps.execFileSync || realExecFileSync;
  const codexPaths = deps.codexPaths || defaultCodexPaths;
  const pluginHost = deps.pluginHost || defaultPluginHost;

  // ── OpenAI branch: shell env OPENAI_API_KEY → fallback to codex CLI suggestion
  if (detectProvider === 'openai') {
    const openaiKey = readShellEnv('OPENAI_API_KEY');
    if (openaiKey && openaiKey.startsWith('sk-')) {
      return { found: true, kind: 'key', key: openaiKey, source: 'shell environment (OPENAI_API_KEY)', provider: 'openai' };
    }
    // No API key — probe codex CLI as a Strategy-2 (subscription) suggestion.
    try {
      if (!hostAllowed()) throw new Error('host identity access not allowed');
      const proc = spawnCodex();
      if (proc.status === 0) {
        const stdout = (proc.stdout || '').trim();
        // Output is freeform like "Logged in using ChatGPT". Surface presence + try to parse account email.
        const emailMatch = stdout.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
        let plan = null;
        try {
          const auth = JSON.parse(fs.readFileSync(codexPaths.codexAuthPath(), 'utf8'));
          const accessToken = auth && auth.tokens && auth.tokens.access_token;
          if (accessToken) {
            const parts = accessToken.split('.');
            if (parts.length >= 2) {
              const pad = '='.repeat((-parts[1].length) & 3);
              const payload = JSON.parse(Buffer.from(parts[1] + pad, 'base64url').toString('utf8'));
              plan = payload && payload['https://api.openai.com/auth'] ? payload['https://api.openai.com/auth'].chatgpt_plan_type || null : null;
            }
          }
        } catch { /* expected: a malformed/absent codex auth file just leaves plan unknown */ }
        return {
          found: false,
          provider: 'openai',
          codex_available: true,
          email: emailMatch ? emailMatch[0] : null,
          plan,
          hint: 'No OPENAI_API_KEY in shell env. Codex CLI is logged in — use it for subscription billing instead.',
        };
      }
    } catch { /* expected: codex not on PATH — the hint below is the answer */ }
    return { found: false, provider: 'openai', hint: 'No OPENAI_API_KEY in shell env. Get a key at platform.openai.com OR install Codex CLI from chatgpt.com/codex' };
  }

  // ── DeepSeek branch: shell env DEEPSEEK_API_KEY only (no CLI subscription path).
  if (detectProvider === 'deepseek') {
    const dsKey = readShellEnv('DEEPSEEK_API_KEY');
    if (dsKey && dsKey.startsWith('sk-')) {
      return { found: true, kind: 'key', key: dsKey, source: 'shell environment (DEEPSEEK_API_KEY)', provider: 'deepseek' };
    }
    return { found: false, provider: 'deepseek', hint: 'No DEEPSEEK_API_KEY in shell env. Get a key at platform.deepseek.com (prepaid — top up first).' };
  }

  // ── Moonshot / Kimi branch: shell env MOONSHOT_API_KEY only.
  if (detectProvider === 'moonshot') {
    const moonshotKey = readShellEnv('MOONSHOT_API_KEY');
    if (moonshotKey) {
      return { found: true, kind: 'key', key: moonshotKey, source: 'shell environment (MOONSHOT_API_KEY)', provider: 'moonshot' };
    }
    return { found: false, provider: 'moonshot', hint: 'No MOONSHOT_API_KEY in shell env. Get a key from the Kimi Open Platform console.' };
  }

  // ── Z.AI branch: shell env ZAI_API_KEY only.
  if (detectProvider === 'zai') {
    const zaiKey = readShellEnv('ZAI_API_KEY');
    if (zaiKey) {
      return { found: true, kind: 'key', key: zaiKey, source: 'shell environment (ZAI_API_KEY)', provider: 'zai' };
    }
    return { found: false, provider: 'zai', hint: 'No ZAI_API_KEY in shell env. Get a key from the Z.AI Open Platform.' };
  }

  // ── Google branch: shell env GOOGLE_API_KEY / GEMINI_API_KEY → fallback to Gemini CLI OAuth
  if (detectProvider === 'google') {
    // The most recent explicit Gemini CLI detection wins: it is the key the page just showed.
    const remembered = takeRememberedKey('google', deps.now ? deps.now() : Date.now());
    if (remembered) return { found: true, kind: 'key', key: remembered.key, source: remembered.source, provider: 'google' };
    const googleKey = readShellEnv('GOOGLE_API_KEY') || readShellEnv('GEMINI_API_KEY');
    if (googleKey && !googleKey.startsWith('ya29.')) {
      const which = readShellEnv('GOOGLE_API_KEY') ? 'GOOGLE_API_KEY' : 'GEMINI_API_KEY';
      return { found: true, kind: 'key', key: googleKey, source: `shell environment (${which})`, provider: 'google' };
    }
    // Fallback to Gemini CLI's OAuth file (existing /api/setup/detect-gemini-cli handles this richly).
    return { found: false, provider: 'google', hint: 'No GOOGLE_API_KEY/GEMINI_API_KEY in shell env. Use the Gemini CLI auto-detection if installed, or get a key at aistudio.google.com/apikey' };
  }

  // ── Anthropic branch: plugin credential detectors / macOS Keychain / shell env.
  let key = '';
  let source = '';
  let gateway = null;

  // 1. Plugin-registered credential detectors (packages/shared/plugin-host). None registered -> skipped.
  for (const detected of pluginHost.runCredentialDetectors({ provider: 'anthropic', home: deps.serverConfig && deps.serverConfig.HOME })) {
    const rawHeaders = detected.headersRaw || Object.entries(detected.headers).map(([k, v]) => `${k}: ${v}`).join('\n');
    if (!rawHeaders || !detected.baseUrl) continue;
    gateway = {
      base_url: detected.baseUrl,
      auth_token: UNUSED_AUTH_TOKEN,
      custom_headers_b64: Buffer.from(rawHeaders).toString('base64'),
      auth_method: detected.authMethod || null,
      detector_id: detected.detectorId,
    };
    source = `${detected.source} (${detected.baseUrl.replace(/https?:\/\//, '').split('/')[0]})`;
    break;
  }

  // 2. Claude Code OAuth token from macOS Keychain (checked before shell env — always freshest)
  if (!gateway && !key && platform === 'darwin' && hostAllowed()) {
    try {
      const credJson = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 3000 }).trim();
      if (credJson) {
        const cred = JSON.parse(credJson);
        const oauth = cred.claudeAiOauth;
        if (oauth && oauth.accessToken) {
          const expired = oauth.expiresAt && oauth.expiresAt < Date.now();
          if (!expired) {
            key = oauth.accessToken;
            source = 'Claude Code (OAuth)';
          } else {
            return { found: false, claude_code_expired: true, provider: 'anthropic', hint: 'Found Claude Code, but the OAuth token has expired. Run "claude" in your terminal once to refresh it, then click Detect again.' };
          }
        }
      }
    } catch { /* expected: keychain item absent / locked — the shell-env fallback below still runs */ }
  }

  // 3. Shell environment (fallback — may be stale if sourced from a previous .env)
  if (!gateway && !key) {
    try {
      const result = readShellEnv('ANTHROPIC_API_KEY');
      if (result && result.length > 5 && result !== UNUSED_AUTH_TOKEN) {
        key = result;
        source = 'shell environment';
      }
    } catch { /* expected: a shell that cannot be read simply yields no key */ }
  }

  if (!gateway && !key) {
    const detectorSuffix = pluginHost.listCredentialDetectors().length ? ', plugin credential detectors' : '';
    return {
      found: false,
      provider: 'anthropic',
      hint: `No API key found. Checked: Claude Code keychain, shell environment${detectorSuffix}. Enter your key manually or get one at console.anthropic.com`,
    };
  }

  // Probe API to discover the best model accessible with this key (best-effort).
  let model;
  if (typeof deps.probeModel === 'function') {
    try {
      const probe = await deps.probeModel(
        key || (gateway ? gateway.auth_token : ''),
        gateway ? gateway.base_url : 'https://api.anthropic.com',
        gateway ? gateway.custom_headers_b64 : null,
      );
      model = probe && probe.model ? probe.model : undefined;
    } catch { /* expected: an unreachable probe just omits the informational model */ }
  }

  if (gateway) {
    return { found: true, kind: 'gateway', gateway, source, provider: 'anthropic', ...(model ? { model } : {}) };
  }
  return { found: true, kind: 'key', key, source, provider: 'anthropic', ...(model ? { model } : {}) };
}

module.exports = {
  rememberDetectedKey,
  takeRememberedKey,
  forgetRememberedKeys,
  REMEMBERED_TTL_MS,
  detectSetupCredential,
  publicDetectionView,
  adoptDetectedCredential,
  maskKey,
  headerNamesFromRaw,
  gatewayHeaderNames,
  isDetectedCredentialEcho,
  isRealGatewaySupplied,
  DETECTED_CREDENTIAL_TOKEN,
  MASK_MIN_LENGTH,
};
