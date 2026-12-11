'use strict';

// Login truth for the coding-agent CLIs.
//
// The CLI's OWN answer is the truth: `claude auth status` prints JSON with
// `loggedIn`, `codex login status` prints "Logged in using ChatGPT" (on stderr).
// A stat of `~/.claude/.credentials.json` is NOT evidence of a login — on macOS
// Claude keeps its credential in the Keychain and Codex may keep it in the
// keyring — so the credential stat is returned as `credential` for display
// only, never as the `signedIn` fact.
//
// Probes are serialised per agent and cached for CACHE_MS; a probe never runs
// when hostIdentityAccessAllowed() (lib/host-identity-access.js) is false, in
// which case signedIn is null and reason is 'probe_unavailable'. Injected
// opts.execFile / opts.env / opts.now are for tests and bypass that gate (same
// convention as host-identity-access.js's injected fakes).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { hostIdentityAccessAllowed } = require('./host-identity-access');
const { getDataDir } = require('./data-dir');
// The shared wait primitive: reusing its single `setTimeout` call site keeps this file free of a new
// registered recovery-timer surface (release/ownership-registry.json).
const { defaultSleep } = require('./agent-cli-update-wait');

const CACHE_MS = 30_000;
const PROBE_TIMEOUT_MS = 15_000;
// Auto-update window: a probe that resolves the CLI to a momentarily missing symlink answers a bare
// ENOENT. One short re-probe (the symlink is back within ~1.5 s) keeps a lane's machine placement from
// turning that transient into a spurious `no_feasible_machine` / `harness_missing`.
const PROBE_MISSING_RETRY_MS = 1500;
const DETAIL_MAX_CHARS = 300;
// A probe answers with a small JSON object / one status line; 1 MiB is generous and keeps
// node's own maxBuffer guard in place (the old spawn loop had no bound at all).
const PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

const AGENTS = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code',
    bin: 'claude',
    args: Object.freeze(['auth', 'status']),
    credentialPath: '~/.claude/.credentials.json',
    // An API key in the child env would make `claude auth status` report the key's
    // provider instead of the subscription login this probe exists to answer.
    stripEnvKeys: Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']),
  }),
  codex: Object.freeze({
    id: 'codex',
    bin: 'codex',
    args: Object.freeze(['login', 'status']),
    credentialPath: '~/.codex/auth.json',
    stripEnvKeys: Object.freeze([]),
  }),
});

const _cache = new Map(); // agentId -> { at, status }
const _inflight = new Map(); // agentId -> Promise<AccountStatus>

function _nowIso(now) {
  return new Date(now).toISOString();
}

function _expandHome(p, env) {
  const raw = String(p || '');
  if (raw !== '~' && !raw.startsWith('~/')) return raw;
  const home = env.HOME || os.homedir() || '';
  return raw === '~' ? home : path.join(home, raw.slice(2));
}

function _excerpt(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX_CHARS);
}

// Information only — see the header. Never the source of `signedIn`.
function _credentialStatus(agent, env) {
  const file = _expandHome(agent.credentialPath, env);
  try {
    const st = fs.statSync(file);
    return { present: st.isFile(), path: agent.credentialPath, mtime: st.mtime.toISOString() };
  } catch {
    /* expected: absent on macOS (Keychain) and for API-key-only installs */
    return { present: false, path: agent.credentialPath, mtime: '' };
  }
}

function _status(agent, env, now, fields) {
  return {
    agentId: agent.id,
    signedIn: null,
    email: '',
    plan: '',
    authMethod: '',
    credential: _credentialStatus(agent, env),
    reason: '',
    detail: '',
    checkedAt: _nowIso(now),
    ...fields,
  };
}

// Runs one CLI probe. Never rejects: every outcome (including a synchronous
// launch throw) resolves to { code, stdout, stderr } or { error, detail }.
// The probe goes through execFile
// (lib/process-launch.js, brokered in the CTM server) instead of a hand-rolled
// spawn + kill timer — the timeout/kill are node's own execFile options, and the
// resolved shapes below are byte-for-byte the ones the spawn loop produced.
function _runCli(command, args, { env, timeoutMs, execFileImpl }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      execFileImpl(command, args, {
        env,
        timeout: timeoutMs,
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        if (!error) {
          finish({ code: 0, stdout: stdout || '', stderr: stderr || '' });
          return;
        }
        // node's own timeout kill is the probe_timeout case: execFile (and the spawn broker
        // behind it) sets `killed` only for its timeout/cancel kill. A child that died on an
        // outside SIGKILL instead keeps today's answer — a non-zero-exit result the parser reads.
        if (error.killed === true) {
          finish({ error: 'timeout', detail: `no answer within ${timeoutMs}ms` });
          return;
        }
        // A launch that never happened (a bare command name not on PATH, a permission
        // error) is not an answer: a string `code`/a `syscall` marks a spawn failure,
        // while a non-zero exit carries a number.
        if (typeof error.code === 'string' || error.syscall) {
          finish({
            error: error.code === 'ENOENT' ? 'missing' : 'spawn_failed',
            detail: _excerpt(error.message),
          });
          return;
        }
        // A non-zero exit IS an answer: the parsers read stdout/stderr and the code.
        finish({ code: typeof error.code === 'number' ? error.code : null, stdout: stdout || '', stderr: stderr || '' });
      });
    } catch (error) {
      finish({ error: 'spawn_failed', detail: _excerpt(error && error.message) }); // HANDLE: synchronous launch throw
    }
  });
}

function _parseClaude(result) {
  if (result.error === 'missing') return { signedIn: null, reason: 'cli_missing', detail: result.detail };
  if (result.error === 'timeout') return { signedIn: null, reason: 'probe_timeout', detail: result.detail };
  if (result.error) return { signedIn: null, reason: 'probe_error', detail: result.detail };
  let parsed = null;
  try {
    parsed = JSON.parse(String(result.stdout || '').trim());
  } catch {
    /* expected: a non-JSON answer is a probe error, never a signed-out answer */
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.loggedIn !== 'boolean') {
    return { signedIn: null, reason: 'probe_error', detail: _excerpt(result.stderr || result.stdout) || `claude auth status exited ${result.code} without the expected JSON object` };
  }
  const fields = {
    email: typeof parsed.email === 'string' ? parsed.email : '',
    plan: typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType : '',
    authMethod: typeof parsed.authMethod === 'string' ? parsed.authMethod : '',
    reason: '',
    detail: '',
  };
  // A signed-out CLI prints {"loggedIn":false,...} AND exits 1 (observed), so the
  // parsed boolean is the login truth — a non-zero exit alone is
  // never read as "signed out". Only an exit != 0 that CLAIMS a login is a failed
  // probe (a contradictory answer is not trustworthy).
  if (parsed.loggedIn === false) return { signedIn: false, ...fields };
  if (result.code !== 0) {
    return { signedIn: null, reason: 'probe_error', detail: _excerpt(result.stderr || result.stdout) || `claude auth status exited ${result.code} while reporting loggedIn:true` };
  }
  return { signedIn: true, ...fields };
}

function _readCodexAuthJson(env) {
  const file = _expandHome(AGENTS.codex.credentialPath, env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    /* expected: absent for an API-key-only install */
    return null;
  }
}

// Plan + account email come from the OAuth JWTs Codex writes into auth.json — the
// same read the old server.js codex probes did (the plan), plus the id_token's
// `email` claim (`codex login status` itself prints no address).
function _codexJwtClaims(auth) {
  const tokens = (auth && auth.tokens) || {};
  const read = (token) => {
    if (!token) return null;
    const parts = String(token).split('.');
    if (parts.length < 2) return null;
    const padding = '='.repeat((-parts[1].length) & 3);
    return JSON.parse(Buffer.from(parts[1] + padding, 'base64url').toString('utf8'));
  };
  try {
    const idClaims = read(tokens.id_token) || {};
    const accessClaims = read(tokens.access_token) || {};
    const openai = idClaims['https://api.openai.com/auth'] || accessClaims['https://api.openai.com/auth'] || {};
    return {
      email: typeof idClaims.email === 'string' ? idClaims.email : '',
      plan: typeof openai.chatgpt_plan_type === 'string' ? openai.chatgpt_plan_type : '',
    };
  } catch {
    /* expected: an opaque or malformed token must not turn a signed-in probe into a failure */
    return { email: '', plan: '' };
  }
}

function _parseCodex(result, env) {
  if (result.error === 'missing') return { signedIn: null, reason: 'cli_missing', detail: result.detail };
  if (result.error === 'timeout') return { signedIn: null, reason: 'probe_timeout', detail: result.detail };
  if (result.error) return { signedIn: null, reason: 'probe_error', detail: result.detail };
  // codex login status prints to STDERR, not stdout — check both streams.
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
  const emailMatch = combined.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
  const email = emailMatch ? emailMatch[0] : '';
  if (/not logged in/i.test(combined)) return { signedIn: false, email, plan: '', authMethod: '', reason: '', detail: '' };
  if (/logged in/i.test(combined)) {
    const auth = _readCodexAuthJson(env);
    const claims = _codexJwtClaims(auth);
    return {
      signedIn: true,
      email: email || claims.email,
      plan: claims.plan,
      authMethod: (auth && typeof auth.auth_mode === 'string') ? auth.auth_mode : 'chatgpt',
      reason: '',
      detail: '',
    };
  }
  if (result.code !== 0) {
    return { signedIn: null, reason: 'probe_error', detail: _excerpt(result.stderr || result.stdout) || `codex login status exited ${result.code}` };
  }
  // Exit 0 with no recognised answer: the CLI's own matcher says "not logged in".
  return { signedIn: false, email, plan: '', authMethod: '', reason: '', detail: _excerpt(combined) };
}

// One resolve + run + parse, factored out so `_probe` can run it a second time after a `missing`
// answer (the CLI path is re-resolved on the retry — the symlink is what came back).
async function _probeOnce(agent, opts) {
  const agentCliCache = require('./agent-cli-cache');
  const cacheFile = opts.cacheFile || path.join(getDataDir(), 'agent-cli-cache.json');
  const command = agentCliCache.resolveCliCommand(agent.bin, {
    cacheFile,
    env: opts.env,
    now: opts.now,
    extraBinDirs: opts.extraBinDirs,
  });
  const childEnv = { ...opts.env };
  for (const key of agent.stripEnvKeys) delete childEnv[key];
  const result = await _runCli(command, agent.args, {
    env: childEnv,
    timeoutMs: opts.timeoutMs || PROBE_TIMEOUT_MS,
    // resolved at call time so a caller can observe/replace the launcher (opts.execFile wins)
    execFileImpl: opts.execFile || require('./process-launch').execFile,
  });
  const parsed = agent.id === 'codex' ? _parseCodex(result, opts.env) : _parseClaude(result);
  return parsed;
}

async function _probe(agent, opts) {
  try {
    let parsed = await _probeOnce(agent, opts);
    // Auto-update window: a `missing` answer is the ONE transient a short re-probe can clear (the
    // symlink is back within ~1.5 s). Re-resolve the CLI path and probe again exactly once.
    if (parsed.reason === 'cli_missing') {
      const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
      await sleep(PROBE_MISSING_RETRY_MS);
      parsed = await _probeOnce(agent, opts);
    }
    return _status(agent, opts.env, opts.now, parsed);
  } catch (error) {
    // HANDLE: a probe must never reject its caller (routes and the broker await it).
    return _status(agent, opts.env, opts.now, {
      reason: 'probe_error',
      detail: _excerpt(error && error.message) || 'probe threw',
    });
  }
}

async function probeAccount(agentId, opts = {}) {
  const agent = AGENTS[String(agentId || '').trim()];
  if (!agent) throw new Error(`probeAccount: unknown agent "${agentId}"`);
  const injected = !!(opts.execFile || opts.env || opts.now);
  if (!injected && !hostIdentityAccessAllowed({ configDir: opts.configDir || getDataDir() })) {
    return _status(agent, opts.env || process.env, Date.now(), {
      reason: 'probe_unavailable',
      detail: 'the coding-agent login probe is limited to the primary instance',
    });
  }
  const env = opts.env || process.env;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const cached = _cache.get(agent.id);
  if (cached && now - cached.at < CACHE_MS) return cached.status;
  const inflight = _inflight.get(agent.id);
  if (inflight) return inflight;
  const pending = _probe(agent, { ...opts, env, now }).then((status) => {
    _cache.set(agent.id, { at: now, status });
    return status;
  });
  _inflight.set(agent.id, pending);
  try {
    return await pending;
  } finally {
    _inflight.delete(agent.id);
  }
}

async function probeAll(opts = {}) {
  const [claudeCode, codex] = await Promise.all([
    probeAccount('claude-code', opts),
    probeAccount('codex', opts),
  ]);
  return { 'claude-code': claudeCode, codex };
}

// Drops the cached probe for one agent (a login tab exit calls this in), or
// every agent when called with no argument.
function invalidate(agentId) {
  const id = String(agentId || '').trim();
  if (id) {
    _cache.delete(id);
    _inflight.delete(id);
    return;
  }
  _cache.clear();
  _inflight.clear();
}

module.exports = { probeAccount, probeAll, invalidate, CACHE_MS, PROBE_TIMEOUT_MS, PROBE_MISSING_RETRY_MS };
