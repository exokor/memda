'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveGwsPaths } = require('@memda/shared/gws-paths');

const { createLoginCapture, isLoopbackUrl, loopbackPortOf } = require('./provider-login-capture');

const {
  browserShimPath,
  loginTabSpec,
  loginTabCreateMessage,
  loginTabExited,
  loginTabExitCode,
  loginTabAlive,
  subscribeLoginTabExit,
} = require('./provider-login-tab');

// The login invocation per provider. `command[0]` is the CLI binary and
// `command.slice(1)` are its login args (see lib/provider-login-tab.js, which
// turns exactly this into the tab's argv).
const DEFAULT_PROVIDERS = Object.freeze({
  claude: {
    id: 'claude',
    label: 'Claude Code',
    // `claude auth login` is the interactive login that actually writes a
    // credential; the token-minting subcommand used here before never saved one.
    command: ['claude', 'auth', 'login'],
    credentialPath: '~/.claude/.credentials.json',
    // The CLI that answers "is this provider signed in?" (lib/coding-agent-auth).
    agentId: 'claude-code',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    command: ['codex', 'login', '--device-auth'],
    credentialPath: '~/.codex/auth.json',
    agentId: 'codex',
  },
  gws: {
    id: 'gws',
    label: 'Google Workspace',
    // Not a coding-agent CLI: no CLI login tab and no probe exist, so its routing
    // map stays its truth (no spawn path is kept for it either).
    command: [],
    credentialPath: '~/.memda/data/gws-account-map.json',
    agentId: null,
  },
});

// The ONE accepted shape of a returned sign-in code —
// `<code>#<state>`, both halves drawn from the vendor's own URL-safe alphabet. The
// code half is capped at 512 chars and the state half at 256 so a hostile body cannot
// smuggle a multi-kilobyte line into the tab's stdin.
const LOGIN_CODE_RE = /^([A-Za-z0-9._~-]{8,512})#([A-Za-z0-9._~-]{8,256})$/;
// The whole input is bounded before anything else runs: the route reads at most 16 KiB,
// and no legitimate paste (a bare code or a full callback URL with scopes) approaches this.
const LOGIN_CODE_MAX_CHARS = 4096;

// Input normalisation, pure and exported for the unit table.
//   Shape A  `<code>#<state>`                            -> { code, state }
//   Shape B  an http(s) URL whose query has `code`/`state` -> { code, state }
// A loopback callback URL is its OWN refusal: its code was issued for the automatic
// `http://localhost:<port>/callback` redirect, while a pasted code is always exchanged
// with the manual redirect — the CLI would answer "Invalid code" for a code the card
// could have refused up front.
function normalizeLoginCode(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || text.length > LOGIN_CODE_MAX_CHARS) return { error: 'code_format_invalid' };
  const direct = LOGIN_CODE_RE.exec(text);
  if (direct) return { code: direct[1], state: direct[2] };
  let parsed = null;
  try {
    parsed = new URL(text);
  } catch {
    /* expected: the trimmed string is neither a `code#state` pair nor a URL */
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { error: 'code_format_invalid' };
  }
  const code = parsed.searchParams.get('code') || '';
  const state = parsed.searchParams.get('state') || '';
  if (!code || !state) return { error: 'code_format_invalid' };
  if (isLoopbackUrl(text)) return { error: 'code_from_loopback_redirect' };
  const split = LOGIN_CODE_RE.exec(`${code}#${state}`);
  if (split) return { code: split[1], state: split[2] };
  return { error: 'code_format_invalid' };
}

function _nowIso() {
  return new Date().toISOString();
}

function _expandHome(p, env = process.env) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  if (raw === '~') return env.HOME || '';
  if (raw.startsWith('~/')) return path.join(env.HOME || '', raw.slice(2));
  return raw;
}

function _redact(text) {
  return String(text || '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/([?&](?:token|code|secret|key)=)[^&\s]+/gi, '$1[redacted]');
}

// Status derivation: the CLI's answer wins.
//   signedIn === true  -> authenticated
//   signedIn === false -> the running flow (if any), else not_authenticated
//   signedIn === null  -> the running flow (if any), else unknown
// A provider with no agent CLI (gws) keeps the credential file as its truth.
function _deriveStatus(provider, account, flow, credential, saved) {
  if (!provider.agentId) {
    return credential.present ? 'authenticated' : (flow ? flow.status : (saved.status || 'not_authenticated'));
  }
  if (!account) return flow ? flow.status : 'unknown';
  if (account.signedIn === true) return 'authenticated';
  if (account.signedIn === false) return flow ? flow.status : 'not_authenticated';
  return flow ? flow.status : 'unknown';
}

// Flow statuses the card treats as "a sign-in tab is open".
const OPEN_FLOW_STATUSES = Object.freeze(['starting', 'running', 'awaiting_user']);

class ProviderLoginBroker {
  constructor(options = {}) {
    this.configDir = options.configDir || require('./data-dir').getDataDir();
    this.statePath = options.statePath || path.join(this.configDir, 'provider-login-state.json');
    this.env = options.env || process.env;
    this.urlSink = this.env.CTM_PROVIDER_LOGIN_URL_SINK || path.join(this.configDir, 'provider-login-urls.jsonl');
    // Injectable for tests: the account probe (lib/coding-agent-auth.probeAll).
    this.probeAll = options.probeAll || null;
    // The login tab is a real CTM terminal session, created through the
    // server's own prepared-create entry point (server.js wires both in).
    this.createSession = options.createSession || null;
    // Has the session restore finished? Until it has, a persisted open flow whose
    // session is not in the registry may simply not be restored yet, and settling it then would
    // kill a live sign-in. server.js wires `() => _restoreCompletedAt > 0`.
    this.sessionsRestored = options.sessionsRestored || (() => true);
    this.getSession = options.getSession || ((sessionId) => {
      try {
        return require('../server-state').getSession(sessionId) || null;
      } catch (error) {
        // HANDLE: no session registry (unit use) — a flow then simply has no tab to track.
        return null;
      }
    });
    // Injectable: the CLI path (server.js resolveAgentCliCommand) and the probe
    // cache invalidation (lib/coding-agent-auth.invalidate).
    this.resolveCli = options.resolveCli || null;
    this.invalidateAccount = options.invalidateAccount || null;
    // The ONE PTY write primitive a returned sign-in code travels through —
    // server.js wires `(session, data) => _writeLifecyclePty(session, data, 'provider-login-code')`.
    // Null in a pure unit context, where submitCode then answers 503 rather than writing.
    this.writeToLoginTab = options.writeToLoginTab || null;
    this.subscriptions = new Map();
    // One output capture subscriber per open flow, keyed by sessionId, disposed on exit.
    this.captures = new Map();
  }

  // One probeAll for the whole state read (the lib caches per agent for CACHE_MS).
  async _probeAccounts() {
    const probeAll = this.probeAll || require('./coding-agent-auth').probeAll;
    try {
      return await probeAll();
    } catch (error) {
      // HANDLE: a probe failure degrades every provider to status 'unknown', never a 500.
      return { _error: (error && error.message) || 'probe failed' };
    }
  }

  // Absolute path of the CLI when the agent-CLI cache knows one, else the bare name
  // (the login shell's own PATH resolves it).
  _resolveCli(bin) {
    if (!bin) return '';
    if (this.resolveCli) return this.resolveCli(bin) || bin;
    try {
      const agentCliCache = require('./agent-cli-cache');
      if (!agentCliCache.DEFAULT_AGENTS.includes(bin)) return bin;
      return agentCliCache.resolveCliCommand(bin, {
        cacheFile: path.join(this.configDir, 'agent-cli-cache.json'),
        env: this.env,
      }) || bin;
    } catch (error) {
      // HANDLE: discovery is best-effort — the bare name still works via PATH.
      return bin;
    }
  }

  _provider(id) {
    const provider = DEFAULT_PROVIDERS[String(id || '').trim().toLowerCase()];
    if (!provider) return null;
    // Test seam: CTM_PROVIDER_LOGIN_<ID>_CLI pins the exact CLI path the login
    // shell `exec`s, so a fixture CLI never depends on the agent-cli-cache/PATH order.
    const cliOverride = String(this.env[`CTM_PROVIDER_LOGIN_${provider.id.toUpperCase()}_CLI`] || '').trim();
    return {
      ...provider,
      cli: cliOverride || this._resolveCli((provider.command || [])[0]),
      credentialPath: this.env[`CTM_PROVIDER_LOGIN_${provider.id.toUpperCase()}_CREDENTIAL_PATH`]
        // gws: an installer instance's routing map lives under its install root (same resolver Memda writes it
        // with); unset MEMDA_INSTALL_ROOT keeps the primary's ~/.memda/data string.
        || (provider.id === 'gws' && this.env.MEMDA_INSTALL_ROOT ? resolveGwsPaths({ env: this.env }).mapFile : provider.credentialPath),
    };
  }

  _readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  _writeState(state) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    fs.writeFileSync(this.statePath, JSON.stringify(state, null, 2));
    try { fs.chmodSync(this.statePath, 0o600); } catch { /* expected: best-effort mode tightening */ }
  }

  _credentialStatus(provider) {
    const file = _expandHome(provider.credentialPath, this.env);
    if (!file) return { present: false, path: provider.credentialPath || '' };
    try {
      const st = fs.statSync(file);
      return {
        present: st.isFile(),
        path: provider.credentialPath || file,
        mtime: st.mtime.toISOString(),
        mode: (st.mode & 0o777).toString(8),
      };
    } catch {
      return { present: false, path: provider.credentialPath || file };
    }
  }

  _latestBrowserUrls() {
    const byProvider = {};
    try {
      const lines = fs.readFileSync(this.urlSink, 'utf8').trim().split(/\n+/).slice(-100);
      for (const line of lines) {
        let row = null;
        try { row = JSON.parse(line); } catch { continue; }
        const provider = String(row.provider || '').trim().toLowerCase();
        const url = String(row.url || '').trim();
        if (!provider || !url) continue;
        byProvider[provider] = { url, at: String(row.at || '') };
      }
    } catch {
      /* expected: no login URL has been recorded yet */
    }
    return byProvider;
  }

  _savedFlow(providerId, saved, browserUrl) {
    if (!saved.flow) {
      // A loopback-only sink row (the CLI's automatic URL, which no remote browser can
      // complete) must not fabricate an awaiting_user flow out of thin air.
      const synthetic = browserUrl && !isLoopbackUrl(browserUrl.url) ? browserUrl : null;
      return synthetic ? {
        id: `${providerId}-browser-url`,
        sessionId: '',
        status: 'awaiting_user',
        verificationUrl: synthetic.url,
        userCode: '',
        state: '',
        callbackPort: loopbackPortOf(synthetic.url),
        codeEntry: '',
        verificationUrlSource: '',
        startedAt: synthetic.at,
        updatedAt: synthetic.at,
        exitedAt: '',
        exitCode: null,
        signal: '',
        error: '',
        outputPreview: '',
        codeSubmittedAt: '',
      } : null;
    }
    // The sink keeps the LAST URL per provider across flows, so a URL recorded before
    // this flow started is the previous attempt's and must not promote this one: the
    // card would offer a dead "Open sign-in page" before the CLI printed anything.
    const startedAt = saved.flow.startedAt || '';
    const urlForThisFlow = browserUrl && (!startedAt || String(browserUrl.at || '') >= startedAt) ? browserUrl : null;
    const sinkUrl = urlForThisFlow ? String(urlForThisFlow.url || '') : '';
    // A loopback sink URL (own host or redirect_uri) never becomes the link — it is the
    // port evidence the card explains the manual paste with. A non-loopback sink URL keeps
    // today's back-fill behaviour for the case where the capture found nothing.
    const loopbackSink = sinkUrl ? isLoopbackUrl(sinkUrl) : false;
    const flow = {
      id: saved.flow.id,
      sessionId: saved.flow.sessionId || '',
      status: saved.flow.status,
      verificationUrl: saved.flow.verificationUrl || (loopbackSink ? '' : sinkUrl),
      userCode: saved.flow.userCode || '',
      state: saved.flow.state || '',
      callbackPort: typeof saved.flow.callbackPort === 'number'
        ? saved.flow.callbackPort
        : (loopbackSink ? loopbackPortOf(sinkUrl) : null),
      codeEntry: saved.flow.codeEntry || '',
      verificationUrlSource: saved.flow.verificationUrlSource || '',
      startedAt,
      updatedAt: saved.flow.updatedAt || urlForThisFlow?.at || '',
      exitedAt: saved.flow.exitedAt || '',
      exitCode: saved.flow.exitCode ?? null,
      signal: saved.flow.signal || '',
      error: saved.flow.error || '',
      outputPreview: _redact(saved.flow.outputPreview || '').slice(-1200),
      // WHEN the user handed the code back. A timestamp only — the code and its
      // state are never persisted.
      codeSubmittedAt: saved.flow.codeSubmittedAt || '',
    };
    // A captured link or a Codex code is proof the CLI is waiting for the human — the tab
    // tells the truth about the flow's status until its exit handler settles it.
    if ((flow.verificationUrl || flow.userCode) && OPEN_FLOW_STATUSES.includes(flow.status) && flow.status !== 'awaiting_user') {
      flow.status = 'awaiting_user';
    }
    return flow;
  }

  // Login truth is the agent CLI's own answer (lib/coding-agent-auth); the credential
  // stat is information only — on macOS Claude keeps its credential in the Keychain and
  // Codex may keep it in the keyring, so a present/absent file proves nothing.
  async getState() {
    const accounts = await this._probeAccounts();
    // A restart ADOPTS an open flow's tab, but the exit watcher and the capture
    // lived only in memory — reconcile them before answering, so THIS read reflects a settle
    // the reconcile just made (the card's 2 s poll is the only reader a stuck flow has).
    this._reconcileOpenFlows(accounts);
    const state = this._readState();
    const browserUrls = this._latestBrowserUrls();
    const providers = {};
    for (const id of Object.keys(DEFAULT_PROVIDERS)) {
      const provider = this._provider(id);
      const saved = state[id] || {};
      const credential = this._credentialStatus(provider);
      const flow = this._savedFlow(id, saved, browserUrls[id] || null);
      const account = provider.agentId ? (accounts[provider.agentId] || null) : null;
      providers[id] = {
        id,
        label: provider.label,
        status: _deriveStatus(provider, account, flow, credential, saved),
        account,
        credential,
        flow,
      };
    }
    return { ok: true, providers };
  }

  _loginTabAlive(sessionId) {
    if (!sessionId) return false;
    return loginTabAlive(this.getSession(sessionId));
  }

  _invalidate(agentId) {
    if (!agentId) return;
    const invalidate = this.invalidateAccount || require('./coding-agent-auth').invalidate;
    try {
      invalidate(agentId);
    } catch {
      /* expected: cache invalidation is best-effort — the next probe is merely cached for CACHE_MS */
    }
  }

  // The login cwd: the caller's, when it is an existing directory, else the home
  // directory (brief: default os.homedir()). Async on purpose: the cwd arrives from a
  // request body, and the request path's main-thread sync-I/O ledger must not grow.
  async _loginCwd(requested) {
    const home = this.env.HOME || require('os').homedir();
    const raw = String(requested || '').trim();
    if (!raw) return home;
    const expanded = raw === '~' ? home : (raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw);
    try {
      return (await fs.promises.stat(expanded)).isDirectory() ? expanded : home;
    } catch {
      /* expected: a missing path or a non-directory cwd is not a login failure — the tab opens in $HOME */
      return home;
    }
  }

  // The ONE state transition that ends a flow — the exit watcher and the
  // login-state reconcile both come here. `status` overrides the exit-code derivation for a
  // tab the restore can no longer find (its account probe decides). Pure with respect to the
  // in-memory maps: the caller owns the latch and the watcher/capture disposal.
  _settleFlow(provider, sessionId, { exitCode = null, signal = '', error = '', status = null } = {}) {
    const next = this._readState();
    const current = next[provider.id]?.flow;
    // Superseded (a newer flow for this provider) or already final: nothing to say.
    if (!current || current.sessionId !== sessionId) return;
    if (current.status === 'completed' || current.status === 'failed') return;
    const code = typeof exitCode === 'number' ? exitCode : null;
    current.status = status || (code === 0 ? 'completed' : 'failed');
    current.exitCode = code;
    current.signal = signal || '';
    // An empty error keeps whatever the flow already carried (the exit path says nothing new).
    if (error) current.error = error;
    current.exitedAt = _nowIso();
    current.updatedAt = current.exitedAt;
    next[provider.id] = { flow: current, status: current.status };
    this._writeState(next);
    this._invalidate(provider.agentId);
  }

  // The persisted open flows are reconciled against the live session
  // registry on every login-state read, because a restart ADOPTS a login tab (its PTY host
  // survives) while the watcher/capture that end the flow were attached only inside start().
  // Idempotent: a flow already watched and captured attaches nothing more.
  _reconcileOpenFlows(accounts) {
    const state = this._readState();
    for (const id of Object.keys(DEFAULT_PROVIDERS)) {
      const saved = state[id];
      const flow = saved && saved.flow;
      if (!flow || !OPEN_FLOW_STATUSES.includes(flow.status) || !flow.sessionId) continue;
      const provider = this._provider(id);
      const sessionId = flow.sessionId;
      const session = this.getSession ? this.getSession(sessionId) : null;
      if (loginTabAlive(session)) {
        if (!this.subscriptions.has(sessionId)) this._watchLoginTab(provider, session, sessionId);
        if (!this.captures.has(sessionId)) this._attachCapture(provider, session, flow);
        continue;
      }
      // The tab is gone: its own exit stamp (when the host still holds it) is the truth.
      if (loginTabExited(session)) {
        this._settleFlow(provider, sessionId, {
          exitCode: loginTabExitCode(session),
          signal: (session && session._exitSignal) || '',
        });
        continue;
      }
      // No session at all: only a FINISHED restore may read that as "the tab is gone" —
      // before it, the session simply may not be restored yet and the flow must stay open.
      if (!session && this.sessionsRestored()) {
        const account = provider.agentId ? (accounts || {})[provider.agentId] : null;
        this._settleFlow(provider, sessionId, {
          exitCode: null,
          error: 'login_tab_gone',
          status: account && account.signedIn === true ? 'completed' : 'failed',
        });
      }
    }
  }

  // Records the exit outcome once the tab is gone, and drops the cached probe so
  // the next login-state read re-runs `claude auth status` / `codex login status`.
  _watchLoginTab(provider, session, sessionId) {
    let settled = false;
    const settle = ({ exitCode, signal }) => {
      if (settled) return;
      settled = true;
      this.subscriptions.delete(sessionId);
      const capture = this.captures.get(sessionId);
      if (capture) {
        if (typeof capture.dispose === 'function') capture.dispose();
        this.captures.delete(sessionId);
      }
      this._settleFlow(provider, sessionId, { exitCode, signal });
    };
    const stamp = () => settle({ exitCode: loginTabExitCode(session), signal: (session && session._exitSignal) || '' });
    // A tab that died between createSession() and this line would never reach a fresh
    // subscriber (node-pty's emitter does not replay), so the exit stamp is checked
    // first — and again after subscribing, to close the check/subscribe window.
    const subscription = loginTabExited(session) ? null : subscribeLoginTabExit(session, settle);
    if (subscription) this.subscriptions.set(sessionId, subscription);
    if (loginTabExited(session)) stamp();
  }

  _writeFlow(provider, flow) {
    const next = this._readState();
    next[provider.id] = { flow, status: flow.status };
    this._writeState(next);
  }

  // The login tab's OWN output is where the CLI prints the link and the code.
  // One subscriber per flow, seeded with the session's flushed tail (the CLI may have
  // printed before createSession resolved), disposed by _watchLoginTab.settle.
  _attachCapture(provider, session, flow) {
    const host = session && (session.ptyProcess || session.pty);
    if (!host || typeof host.onData !== 'function') return;
    let subscription = null;
    try {
      const capture = createLoginCapture({
        providerId: provider.id,
        seed: String(session._textTail || ''),
        onUpdate: (fields) => this._recordCaptured(provider, flow.sessionId, fields),
      });
      subscription = host.onData((data) => capture.feed(data));
    } catch {
      /* expected: a host that refuses a data subscriber — the flow still settles on exit */
      return;
    }
    this.captures.set(flow.sessionId, subscription);
  }

  // Merges what the capture froze into the persisted flow. A flow that is gone, superseded
  // or already final is left alone: capture is evidence, never a state resurrection.
  _recordCaptured(provider, sessionId, fields) {
    const state = this._readState();
    const current = state[provider.id]?.flow;
    if (!current || current.sessionId !== sessionId) return;
    if (current.status === 'completed' || current.status === 'failed') return;
    const next = { ...current };
    if (fields.verificationUrl && !isLoopbackUrl(fields.verificationUrl)) {
      next.verificationUrl = fields.verificationUrl;
      next.verificationUrlSource = 'cli-print';
    }
    if (fields.state) next.state = fields.state;
    if (fields.userCode) next.userCode = fields.userCode;
    if (typeof fields.callbackPort === 'number') next.callbackPort = fields.callbackPort;
    if (fields.codeEntry) next.codeEntry = fields.codeEntry;
    if ((next.status === 'starting' || next.status === 'running') && (next.verificationUrl || next.userCode)) {
      next.status = 'awaiting_user';
    }
    next.updatedAt = _nowIso();
    this._writeFlow(provider, next);
  }

  // POST /api/providers/:id/login — opens the provider's login tab.
  async start(id, opts = {}) {
    const provider = this._provider(id);
    if (!provider) return { ok: false, status: 404, error: 'provider_not_found' };
    const spec = loginTabSpec(provider.id);
    if (!spec || !(provider.command || []).length) {
      return { ok: false, status: 409, error: 'provider_login_not_supported', provider: provider.id };
    }
    // Only an OPEN flow can be "already running": a completed/failed flow is history,
    // and its session object may still be in the registry (so its ptyProcess alone
    // would block a legitimate retry).
    const previous = this._readState()[provider.id]?.flow || null;
    if (previous && OPEN_FLOW_STATUSES.includes(previous.status) && this._loginTabAlive(previous.sessionId)) {
      return {
        ok: false,
        status: 409,
        error: 'provider_login_already_running',
        provider: provider.id,
        sessionId: previous.sessionId,
        flow: this._savedFlow(provider.id, { flow: previous }, null),
      };
    }
    if (!this.createSession) {
      return { ok: false, status: 503, error: 'provider_login_unavailable', provider: provider.id };
    }

    const sessionId = crypto.randomUUID();
    const startedAt = _nowIso();
    const flow = {
      id: `${provider.id}-${Date.now()}`,
      sessionId,
      status: 'starting',
      verificationUrl: '',
      userCode: '',
      state: '',
      callbackPort: null,
      codeEntry: '',
      verificationUrlSource: '',
      startedAt,
      updatedAt: startedAt,
      exitedAt: '',
      exitCode: null,
      signal: '',
      error: '',
      outputPreview: '',
      codeSubmittedAt: '',
    };
    this._writeFlow(provider, flow);

    const msg = loginTabCreateMessage({
      spec,
      sessionId,
      cliPath: provider.cli,
      cwd: await this._loginCwd(opts.cwd),
      env: this.env,
      urlSink: this.urlSink,
    });
    let session = null;
    try {
      session = await this.createSession(msg);
    } catch (error) {
      // HANDLE: the route answers 500 with the flow recorded as failed; the card shows
      // "Try again" from the same flow record it polls.
      const message = _redact((error && error.message) || 'session create failed').slice(0, 300);
      this._writeFlow(provider, { ...flow, status: 'failed', updatedAt: _nowIso(), exitedAt: _nowIso(), error: message });
      return { ok: false, status: 500, error: 'provider_login_failed', provider: provider.id, message };
    }
    session = session || this.getSession(sessionId);
    if (!session) {
      const message = 'the login tab was not retained';
      this._writeFlow(provider, { ...flow, status: 'failed', updatedAt: _nowIso(), exitedAt: _nowIso(), error: message });
      return { ok: false, status: 500, error: 'provider_login_failed', provider: provider.id, message };
    }

    const running = { ...flow, status: 'running', updatedAt: _nowIso() };
    this._writeFlow(provider, running);
    this._watchLoginTab(provider, session, sessionId);
    this._attachCapture(provider, session, running);
    return { ok: true, provider: provider.id, sessionId, flow: running };
  }

  // POST /api/providers/:id/login/code — hands a code the user pasted on the card back to
  // the flow's OWN login tab. Every refusal is checked BEFORE the write, and the
  // write itself happens EXACTLY ONCE, here: `<code>#<state>\r` through the injected
  // `writeToLoginTab` (server.js binds it to `_writeLifecyclePty(session, data,
  // 'provider-login-code')`, so the user-recency clocks stay untouched). No keystroke replay, no
  // retry, no write to any other session, and the code/state never enter a response, a log line
  // or the flow record.
  async submitCode(id, { code } = {}) {
    const provider = this._provider(id);
    if (!provider) return { ok: false, status: 404, error: 'provider_not_found' };
    const saved = this._readState()[provider.id] || {};
    const flow = saved.flow || null;
    if (!flow || !OPEN_FLOW_STATUSES.includes(flow.status)) {
      return { ok: false, status: 409, error: 'provider_login_not_open', provider: provider.id };
    }
    const session = this.getSession(flow.sessionId);
    if (!loginTabAlive(session)) {
      return { ok: false, status: 409, error: 'login_tab_gone', provider: provider.id, sessionId: flow.sessionId };
    }
    // Only a provider whose code travels browser -> card -> tab can accept one. Codex
    // ('browser') and a not-yet-captured flow ('') are refused with their own answer.
    if (flow.codeEntry !== 'paste') {
      return {
        ok: false,
        status: 409,
        error: 'code_entry_not_supported',
        provider: provider.id,
        codeEntry: flow.codeEntry || '',
      };
    }
    const normalized = normalizeLoginCode(code);
    if (normalized.error) return { ok: false, status: 400, error: normalized.error };
    if (flow.state && normalized.state !== flow.state) {
      return { ok: false, status: 400, error: 'code_state_mismatch' };
    }
    if (!this.writeToLoginTab) {
      return { ok: false, status: 503, error: 'provider_login_unavailable', provider: provider.id };
    }
    const written = this.writeToLoginTab(session, `${normalized.code}#${normalized.state}\r`);
    if (!written || written.posted === false) {
      return { ok: false, status: 409, error: 'login_tab_gone', provider: provider.id, sessionId: flow.sessionId };
    }
    const next = { ...flow };
    next.updatedAt = _nowIso();
    next.codeSubmittedAt = next.updatedAt;
    this._writeFlow(provider, next);
    return {
      ok: true,
      status: 200,
      provider: provider.id,
      sessionId: flow.sessionId,
      flow: this._savedFlow(provider.id, { flow: next }, null),
    };
  }
}

module.exports = {
  ProviderLoginBroker,
  DEFAULT_PROVIDERS,
  OPEN_FLOW_STATUSES,
  browserShimPath,
  normalizeLoginCode,
  _deriveStatus,
};
