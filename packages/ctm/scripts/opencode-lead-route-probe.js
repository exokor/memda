'use strict';

// Probe: prove on the INSTALLED opencode (1.19.5) that the `ctm-lead` provider entry the
// routed-launch code builds actually reaches a local proxy listener the way the launch path intends.
//
// It starts a throwaway HTTP listener on 127.0.0.1 (random port), records method/path/Authorization
// and JSON body.model for every request, and answers `POST .../v1/messages` with a minimal valid
// Anthropic SSE stream so `opencode run` completes. Everything runs under FRESH isolated XDG dirs --
// CTM never reads or writes ~/.config/opencode or ~/.local/share/opencode, and this script
// never logs in. Only the child processes this script itself started are killed, and every run is
// bounded by RUN_TIMEOUT_MS.
//
//   The listener saw `Bearer probe-token-123` (NOT the literal `{env:CTM_LEAD_TOKEN}`)
//   Path is `/r/a/v1/messages` and the auth header is `Authorization: Bearer ...`
//   body.model === 'probe-wire-model'
//   A `-s <session>` resume whose config points at alias `b` hits `/r/b/...`
//
// Fallbacks: if the first check fails, switch authToken to the literal token and re-probe; if
// the second fails, use options.headers.Authorization = 'Bearer {env:CTM_LEAD_TOKEN}' and re-probe; if the
// third or fourth fails, STOP and reassess. Exit code is 0 only when all four pass.

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { opencodeLeadProvider } = require('../lib/session-create/opencode-lead-provider');

const OPENCODE_BIN = process.env.OPENCODE_BIN || '/opt/homebrew/bin/opencode';
const RUN_TIMEOUT_MS = 60000;
const WIRE_MODEL = 'probe-wire-model';
const TOKEN = 'probe-token-123';

function log(line) { process.stdout.write(line + '\n'); }

// ---- the throwaway listener -------------------------------------------------------------------
function startListener() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let model = null;
      try { const parsed = JSON.parse(raw || '{}'); model = parsed && parsed.model != null ? parsed.model : null; } catch { model = null; }
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization || null, model });
      if (req.method === 'POST' && /\/v1\/messages(\?|$)/.test(req.url || '')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write('event: message_start\n');
        res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_probe_1', type: 'message', role: 'assistant', model: WIRE_MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
        res.write('event: content_block_start\n');
        res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write('event: content_block_delta\n');
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`);
        res.write('event: content_block_stop\n');
        res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        res.write('event: message_delta\n');
        res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`);
        res.write('event: message_stop\n');
        res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }));
  });
}

// ---- isolated opencode environment ------------------------------------------------------------
let tempRoot = null;
function freshXdgEnv() {
  if (!tempRoot) {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oc-probe-'));
  }
  const dirs = {
    XDG_CONFIG_HOME: path.join(tempRoot, 'config'),
    XDG_DATA_HOME: path.join(tempRoot, 'data'),
    XDG_STATE_HOME: path.join(tempRoot, 'state'),
    XDG_CACHE_HOME: path.join(tempRoot, 'cache'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  return dirs;
}

function configContentFor({ port, alias, authToken }) {
  const provider = opencodeLeadProvider({ proxyPort: port, alias, wireModelId: WIRE_MODEL, display: 'Probe Wire', contextTokens: 100000, maxOutputTokens: 8192 });
  if (authToken) provider.options.authToken = authToken;
  return JSON.stringify({ provider: { 'ctm-lead': provider }, model: 'ctm-lead/lead' });
}

function runOpencode(env, args) {
  return new Promise((resolve) => {
    const child = spawn(OPENCODE_BIN, args, { env, cwd: tempRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* already gone */ } }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: null, timedOut, stdout, stderr, spawnError: String(err && err.message || err) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, timedOut, stdout, stderr, spawnError: null }); });
  });
}

function sessionIdFromOutput(stdout) {
  const match = stdout.match(/"(?:sessionID|session_id|sessionId)"\s*:\s*"([^"]+)"/);
  return match ? match[1] : null;
}

async function listSessionIds(env) {
  const out = await runOpencode(env, ['session', 'list']);
  const ids = [];
  for (const line of String(out.stdout).split('\n')) {
    const match = line.match(/ses_[A-Za-z0-9]+/);
    if (match) ids.push(match[0]);
  }
  return ids;
}

async function main() {
  const results = {};
  const notes = [];
  const { server, requests, port } = await startListener();
  log(`[probe] listener on 127.0.0.1:${port}; opencode=${OPENCODE_BIN}`);
  try {
    const xdg = freshXdgEnv();
    const baseEnv = {
      ...process.env,
      ...xdg,
      HOME: tempRoot,
      CTM_LEAD_TOKEN: TOKEN,
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_TELEMETRY: '1',
    };

    // ---- run 1: alias 'a' + --model ctm-lead/lead -----------------------------
    const envA = { ...baseEnv, OPENCODE_CONFIG_CONTENT: configContentFor({ port, alias: 'a' }) };
    const run1 = await runOpencode(envA, ['run', '--format', 'json', '--model', 'ctm-lead/lead', 'say ok']);
    notes.push(`run1 exit=${run1.code} timedOut=${run1.timedOut} spawnError=${run1.spawnError || 'none'} requests=${requests.length}`);
    if (run1.stderr) notes.push(`run1 stderr (tail): ${run1.stderr.split('\n').slice(-6).join(' | ').slice(0, 900)}`);

    const mainRequests = requests.filter((r) => r.method === 'POST' && /\/v1\/messages(\?|$)/.test(r.path || ''));
    // A rejected config sends no request at all; name it so a schema change in a later OpenCode is
    // not misread as an auth or routing failure (an earlier probe found `limit.output` required this way).
    if (mainRequests.length === 0 && /Configuration is invalid/.test(run1.stderr)) {
      notes.push('ROOT CAUSE: opencode rejected OPENCODE_CONFIG_CONTENT (see stderr above); no request was sent.');
    }
    const first = mainRequests[0] || null;
    results['P-R1'] = !!(first && first.authorization === `Bearer ${TOKEN}`);
    results['P-R2'] = !!(first && first.path && first.path.startsWith('/r/a/v1/messages')
      && /^Bearer\s+.+/.test(first.authorization || ''));
    results['P-R3'] = !!(first && first.model === WIRE_MODEL);

    // ---- run 2: resume -s <sid> with alias 'b' ------------------------------------------
    let sid = sessionIdFromOutput(run1.stdout);
    if (!sid) {
      const ids = await listSessionIds(envA);
      sid = ids[0] || null;
      notes.push(`session id resolved via \`opencode session list\` (${ids.length} found)`);
    } else {
      notes.push('session id resolved from the run\'s JSON event stream');
    }
    if (sid) {
      const envB = { ...baseEnv, OPENCODE_CONFIG_CONTENT: configContentFor({ port, alias: 'b' }) };
      const run2 = await runOpencode(envB, ['run', '--format', 'json', '--model', 'ctm-lead/lead', '-s', sid, 'say ok again']);
      notes.push(`run2 exit=${run2.code} timedOut=${run2.timedOut} spawnError=${run2.spawnError || 'none'} sid=${sid}`);
      if (run2.stderr) notes.push(`run2 stderr (tail): ${run2.stderr.split('\n').slice(-6).join(' | ').slice(0, 900)}`);
      results['P-R4'] = requests.some((r) => r.method === 'POST' && /^\/r\/b\//.test(r.path || ''));
    } else {
      results['P-R4'] = false;
      notes.push('P-R4 SKIPPED: no session id could be found (see `opencode session list` output)');
    }

    // ---- report ---------------------------------------------------------------------------------
    log('\n=== recorded requests ===');
    for (const r of requests) {
      log(`${r.method} ${r.path} authorization=${r.authorization ? r.authorization.replace(TOKEN, '<token>') : '(none)'} model=${r.model}`);
    }
    log('\n=== probe results ===');
    for (const key of ['P-R1', 'P-R2', 'P-R3', 'P-R4']) log(`${key}: ${results[key] ? 'PASS' : 'FAIL'}`);
    log('\n=== notes ===');
    for (const note of notes) log(`- ${note}`);

    const allPass = results['P-R1'] && results['P-R2'] && results['P-R3'] && results['P-R4'];
    process.exitCode = allPass ? 0 : 1;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

main().catch((err) => { process.stderr.write(`[probe] fatal: ${err && err.stack || err}\n`); process.exitCode = 2; });
