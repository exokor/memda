#!/usr/bin/env node
'use strict';

// Measures the fixed launch-time context floor a CTM (or terminal) Claude session pays before
// the first prompt, plus the Codex counterpart read from the newest rollout. This is a
// measurement tool, not a launcher -- it never edits ~/.claude.json, ~/.claude/settings.json,
// MEMORY.md, or ~/.codex/config.toml; it only reads them and, for Claude, spawns
// the exact CTM launch argv (via buildClaudeMcpArgs, the single writer) against a loopback
// sink so nothing reaches a real model and nothing is billed.
//
// Usage: node bin/context-budget.js --cwd <dir> [--profile core|none|full] [--json <out>]
//        [--check] [--keep-capture <path>] [--claude-bin <path>] [--no-rss] [--home <dir>]
//        [--baseline <path>] [--no-record]
//
// By default, a successful capture also writes the measured tokensEst to
// recordPathFor({homeDir, cwd, profile}) (lib/context-budget-record.js) -- the fixed
// location the read-only GET /api/context-budget route reads. --no-record disables this.
//
// Exit codes: 0 ok; 3 over ceiling (--check); 4 missing baseline (--check); 5 capture timeout;
// 1 other. Never prints prompt text, tool descriptions, or tokens -- see printReport().

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const { buildClaudeMcpArgs, CORE_MCP_SERVERS, MCP_PROFILES } = require('../lib/lifecycle-wake-experiment');
const { recordPathFor } = require('../lib/context-budget-record');
// This tool spawns the REAL
// `claude`, and `--fast`/`--full` run it from a test gate. Its child env is the sandbox CLI
// env, so the child's PATH is the allow-list (never the caller's inherited tail, whose entry 1
// can be a managed plugin `gh` wrapper that auto-starts `gh auth login --web`) and the
// no-prompt/no-browser sandbox knobs apply. HOME is deliberately NOT changed: this tool's contract
// measures the real ~/.claude / ~/.codex context floor.
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { where: whereOnPath } = require('@memda/shared/platform/shell.js');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

// The ratio observed between the captured 143,066-byte tool block and vLLM's
// tokenizer count for the same request family. An estimate, not billing truth --
// the live comparison against the model chip's first-turn input_tokens is the calibration, and
// the ratchet (compareToBaseline) carries a 5% band for exactly that reason.
const BYTES_PER_TOKEN_ESTIMATE = 3.8;

const CAPTURE_HANG_GUARD_MS = 300_000; // Hang guard, ~5x the measured 50-59 s time-to-first-request (MCP start-up) at load ~45; never a verdict

const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/g;
const HOOK_HINT_RE = /\bhook\b|SessionStart/i;
const CONTENTS_OF_MARKER = 'Contents of ';

const CANNED_RESPONSE = Object.freeze({
  id: 'msg_x',
  type: 'message',
  role: 'assistant',
  model: 'x',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

// ---------------------------------------------------------------------------
// Pure parsing: tools[] -> {count, bytes, byServer}
// ---------------------------------------------------------------------------

// Builtin tools have no `mcp__` prefix; MCP tools are `mcp__<server>__<tool>`. Split on the
// first two `__` boundaries rather than a name regex, because a server name never contains `__`
// but a tool name after it may (e.g. mcp__helpers__helpers_diagnostics).
// Everything that is not `mcp__<server>__...` (including a bare `mcp__x` with no second `__`)
// falls into the 'builtin' bucket -- deliberately simple and deterministic.
function toolServerBucket(name) {
  const text = String(name || '');
  if (!text.startsWith('mcp__')) return 'builtin';
  const rest = text.slice('mcp__'.length);
  const idx = rest.indexOf('__');
  return idx >= 0 ? rest.slice(0, idx) : 'builtin';
}

function summarizeTools(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const byServer = {};
  let bytes = 0;
  for (const tool of list) {
    const toolBytes = Buffer.byteLength(JSON.stringify(tool == null ? {} : tool), 'utf8');
    bytes += toolBytes;
    const bucket = toolServerBucket(tool && tool.name);
    if (!byServer[bucket]) byServer[bucket] = { count: 0, bytes: 0 };
    byServer[bucket].count += 1;
    byServer[bucket].bytes += toolBytes;
  }
  return { count: list.length, bytes, byServer };
}

function sumSystemBytes(system) {
  if (!Array.isArray(system)) return 0;
  return system.reduce((sum, block) => sum + Buffer.byteLength(String((block && block.text) || ''), 'utf8'), 0);
}

// Each injected file inside a system-reminder block is introduced by the literal marker
// `Contents of <absolute path> (`. We slice from one marker to the next (or to the end of the
// block) and treat that whole slice's byte length as that file's cost -- simple, deterministic,
// and it naturally captures the closing `)` description and any trailing whitespace the harness
// added, which is exactly what the session actually paid for that block.
function findInstructionFiles(text) {
  const str = String(text || '');
  const positions = [];
  let idx = str.indexOf(CONTENTS_OF_MARKER);
  while (idx !== -1) {
    positions.push(idx);
    idx = str.indexOf(CONTENTS_OF_MARKER, idx + CONTENTS_OF_MARKER.length);
  }
  const files = [];
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i];
    const end = i + 1 < positions.length ? positions[i + 1] : str.length;
    const chunk = str.slice(start, end);
    const afterMarker = chunk.slice(CONTENTS_OF_MARKER.length);
    const parenIdx = afterMarker.indexOf(' (');
    const rawPath = parenIdx >= 0 ? afterMarker.slice(0, parenIdx) : afterMarker.split('\n')[0];
    files.push({ path: rawPath.trim(), bytes: Buffer.byteLength(chunk, 'utf8') });
  }
  return files;
}

// The first user message's remaining bytes (git status, attribution reminder, hook output) --
// everything in a <system-reminder> block that isn't one of the `Contents of` file slices --
// go to `hooks` when the block mentions "hook" or "SessionStart", otherwise `other`. Text outside
// any <system-reminder> block (the literal user prompt, when present) is also `other`.
function summarizeFirstUserMessage(firstUserMessage) {
  const textBlocks = firstUserMessage && Array.isArray(firstUserMessage.content)
    ? firstUserMessage.content.filter((block) => block && block.type === 'text').map((block) => String(block.text || ''))
    : [];
  const files = [];
  let hooksBytes = 0;
  let otherBytes = 0;
  for (const blockText of textBlocks) {
    const reminders = [...blockText.matchAll(SYSTEM_REMINDER_RE)].map((match) => match[1]);
    if (!reminders.length) {
      otherBytes += Buffer.byteLength(blockText, 'utf8');
      continue;
    }
    for (const inner of reminders) {
      const innerFiles = findInstructionFiles(inner);
      files.push(...innerFiles);
      const filesBytes = innerFiles.reduce((sum, file) => sum + file.bytes, 0);
      const blockBytes = Buffer.byteLength(inner, 'utf8');
      const remainder = Math.max(0, blockBytes - filesBytes);
      if (HOOK_HINT_RE.test(inner)) hooksBytes += remainder;
      else otherBytes += remainder;
    }
  }
  const totalBytes = Buffer.byteLength(textBlocks.join(''), 'utf8');
  return { files, hooks: hooksBytes, other: otherBytes, bytes: totalBytes };
}

// The single parser for a captured Anthropic Messages request body (see runCapture below).
// Pure and synchronous so tests can hand it a fixture body without spawning anything.
function parseCapturedBody(body) {
  const safeBody = body && typeof body === 'object' ? body : {};
  const tools = summarizeTools(safeBody.tools);
  const system = { bytes: sumSystemBytes(safeBody.system) };
  const messages = Array.isArray(safeBody.messages) ? safeBody.messages : [];
  const firstUserMessage = messages.find((message) => message && message.role === 'user') || null;
  const instructions = summarizeFirstUserMessage(firstUserMessage);
  const totalBytes = tools.bytes + system.bytes + instructions.bytes;
  const tokensEst = Math.round(totalBytes / BYTES_PER_TOKEN_ESTIMATE);
  return { tools, system, instructions, totalBytes, tokensEst };
}

// ---------------------------------------------------------------------------
// MCP configured/connected/failed
// ---------------------------------------------------------------------------

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    /* expected: missing file, unreadable file, or invalid JSON -- treated as "no servers";
       this is a read of the user's own config, never an error worth surfacing. */
    return null;
  }
}

// Union of every scope Claude Code itself would read for `cwd`, minus that project's
// disabledMcpServers -- mirrors resolveCoreClaudeMcpServers's scope precedence in
// lib/lifecycle-wake-experiment.js without depending on its (unexported) internals.
function computeConfiguredMcpServers({ homeDir = '', cwd = '' } = {}) {
  const claudeJson = homeDir ? readJsonSafe(path.join(homeDir, '.claude.json')) : null;
  const userScope = (claudeJson && claudeJson.mcpServers) || {};
  const projectEntry = claudeJson && claudeJson.projects && cwd ? claudeJson.projects[cwd] : null;
  const projectScope = (projectEntry && projectEntry.mcpServers) || {};
  const disabled = new Set((projectEntry && projectEntry.disabledMcpServers) || []);
  const mcpJson = cwd ? readJsonSafe(path.join(cwd, '.mcp.json')) : null;
  const localScope = (mcpJson && mcpJson.mcpServers) || {};
  const names = new Set([...Object.keys(userScope), ...Object.keys(projectScope), ...Object.keys(localScope)]);
  const configuredAll = [...names].filter((name) => !disabled.has(name)).sort();
  return { configuredAll, disabledForProject: [...disabled] };
}

function computeMcpStatus({ homeDir, cwd, profile, toolsByServer }) {
  const { configuredAll } = computeConfiguredMcpServers({ homeDir, cwd });
  const connected = configuredAll.filter((name) => toolsByServer && toolsByServer[name]);
  const failed = configuredAll.filter((name) => !(toolsByServer && toolsByServer[name]));
  let configuredForRun = configuredAll;
  if (profile === 'core') configuredForRun = configuredAll.filter((name) => CORE_MCP_SERVERS.includes(name));
  else if (profile === 'none') configuredForRun = [];
  const suggestedDisable = failed.length ? JSON.stringify({ disabledMcpServers: failed }) : null;
  return { configuredAll, configuredForRun, connected, failed, suggestedDisable };
}

// ---------------------------------------------------------------------------
// Disk-measured skills/agents (interactive-only listing, not in the headless body)
// ---------------------------------------------------------------------------

function walkFiles(dir, matches, results = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    /* expected: directory absent -- e.g. no ~/.claude/skills tree yet */
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, matches, results);
    else if (matches(entry.name)) results.push(full);
  }
  return results;
}

function extractFrontmatterField(content, field) {
  const match = String(content || '').match(new RegExp(`^${field}:\\s*(.+)$`, 'm'));
  return match ? match[1].trim() : '';
}

function measureSkillFileBytes(filePath) {
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    /* expected: file removed between readdir and read (race with concurrent plugin update) */
    return 0;
  }
  const name = extractFrontmatterField(content, 'name');
  const description = extractFrontmatterField(content, 'description');
  return Buffer.byteLength(`name: ${name}\ndescription: ${description}`, 'utf8');
}

// Personal skills (~/.claude/skills/**/SKILL.md) plus every plugin's cached skills
// (~/.claude/plugins/cache/<marketplace>/<plugin>/skills/*/SKILL.md) -- byPlugin is keyed by
// cache directory name (marketplace/plugin) rather than filtered to enabledPlugins, per the
// brief's fallback: mapping enabledPlugins reliably is out of scope here.
function measureSkillsFromDisk(homeDir) {
  const isSkillMd = (name) => name === 'SKILL.md';
  const personalFiles = walkFiles(path.join(homeDir, '.claude', 'skills'), isSkillMd);
  const personalBytes = personalFiles.reduce((sum, file) => sum + measureSkillFileBytes(file), 0);
  const byPlugin = { personal: { count: personalFiles.length, bytes: personalBytes } };
  let pluginCount = 0;
  let pluginBytes = 0;
  const cacheDir = path.join(homeDir, '.claude', 'plugins', 'cache');
  let marketplaces = [];
  try {
    marketplaces = fs.readdirSync(cacheDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    /* expected: no plugins cache on this machine */
  }
  for (const marketplace of marketplaces) {
    const marketplaceDir = path.join(cacheDir, marketplace.name);
    let plugins = [];
    try {
      plugins = fs.readdirSync(marketplaceDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      /* expected: marketplace dir removed mid-scan */
      continue;
    }
    for (const plugin of plugins) {
      const skillFiles = walkFiles(path.join(marketplaceDir, plugin.name, 'skills'), isSkillMd);
      if (!skillFiles.length) continue;
      const bytes = skillFiles.reduce((sum, file) => sum + measureSkillFileBytes(file), 0);
      byPlugin[`${marketplace.name}/${plugin.name}`] = { count: skillFiles.length, bytes };
      pluginCount += skillFiles.length;
      pluginBytes += bytes;
    }
  }
  return { source: 'disk', count: personalFiles.length + pluginCount, bytes: personalBytes + pluginBytes, byPlugin };
}

function measureAgentsFromDisk(homeDir) {
  const agentsDir = path.join(homeDir, '.claude', 'agents');
  let files = [];
  try {
    files = fs.readdirSync(agentsDir).filter((name) => name.endsWith('.md'));
  } catch {
    /* expected: no personal agents dir */
  }
  let bytes = 0;
  for (const file of files) {
    let content = '';
    try {
      content = fs.readFileSync(path.join(agentsDir, file), 'utf8');
    } catch {
      /* expected: file removed between readdir and read */
      continue;
    }
    bytes += Buffer.byteLength(extractFrontmatterField(content, 'description'), 'utf8');
  }
  return { source: 'disk', count: files.length, bytes };
}

// ---------------------------------------------------------------------------
// Codex floor: newest rollout's first token_count event
// ---------------------------------------------------------------------------

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    /* expected: a segment of the sessions tree does not exist yet */
    return [];
  }
}

function listRolloutFiles(sessionsRoot) {
  const files = [];
  for (const year of safeReaddir(sessionsRoot)) {
    for (const month of safeReaddir(path.join(sessionsRoot, year))) {
      const dayRoot = path.join(sessionsRoot, year, month);
      for (const day of safeReaddir(dayRoot)) {
        const dayDir = path.join(dayRoot, day);
        for (const file of safeReaddir(dayDir)) {
          if (!file.startsWith('rollout-') || !file.endsWith('.jsonl')) continue;
          const full = path.join(dayDir, file);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            /* expected: file removed between readdir and stat */
          }
          files.push({ path: full, mtimeMs });
        }
      }
    }
  }
  return files;
}

function readFirstLine(filePath) {
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    /* expected: rollout removed/rotated between listing and read */
    return '';
  }
  const idx = content.indexOf('\n');
  return idx >= 0 ? content.slice(0, idx) : content;
}

function readRolloutCwd(filePath) {
  const firstLine = readFirstLine(filePath);
  if (!firstLine.trim()) return '';
  try {
    const parsed = JSON.parse(firstLine);
    return String((parsed && parsed.payload && parsed.payload.cwd) || (parsed && parsed.cwd) || '');
  } catch {
    /* expected: first line is not the cwd-bearing JSON record we expect */
    return '';
  }
}

// Scans line by line for the FIRST `token_count` event_msg and reports its last_token_usage
// (falling back to total_token_usage if last is absent, per the brief) -- never logs the
// rollout's actual content (privacy).
function readFirstTokenCount(filePath) {
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    /* expected: rollout removed/rotated between listing and read */
    return null;
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      /* expected: partial/corrupt trailing line in an in-progress rollout */
      continue;
    }
    if (!parsed || parsed.type !== 'event_msg' || !parsed.payload || parsed.payload.type !== 'token_count') continue;
    const info = parsed.payload.info || {};
    const usage = info.last_token_usage || info.total_token_usage;
    if (!usage) continue;
    return {
      firstTurnInputTokens: Number(usage.input_tokens) || 0,
      cachedTokens: Number(usage.cached_input_tokens) || 0,
    };
  }
  return null;
}

function readCodexFloor({ homeDir = '', cwd = '' } = {}) {
  const sessionsRoot = path.join(homeDir, '.codex', 'sessions');
  const rollouts = listRolloutFiles(sessionsRoot);
  if (!rollouts.length) return null;
  rollouts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let chosen = null;
  for (const rollout of rollouts) {
    if (cwd && readRolloutCwd(rollout.path) === cwd) {
      chosen = rollout;
      break;
    }
  }
  const cwdMatched = Boolean(chosen);
  if (!chosen) chosen = rollouts[0];
  const tokenCount = readFirstTokenCount(chosen.path);
  return {
    rolloutPath: chosen.path,
    cwdMatched,
    firstTurnInputTokens: tokenCount ? tokenCount.firstTurnInputTokens : null,
    cachedTokens: tokenCount ? tokenCount.cachedTokens : null,
  };
}

// ---------------------------------------------------------------------------
// runCapture: spawn a claude-shaped binary against a loopback sink
// ---------------------------------------------------------------------------

function tailBuffer(chunks, maxLen = 2000) {
  const text = Buffer.concat(chunks).toString('utf8');
  return text.length > maxLen ? text.slice(-maxLen) : text;
}

// A real `claude -p` launch is not always exactly one request: a SessionStart hook (or any
// other hook) that itself calls the model inherits the child's env, so it dials the SAME
// loopback sink and races the main turn's request. The sink therefore accepts every request it
// sees (answering each with the canned end_turn message) instead of closing after the first,
// and this picks the one that actually looks like the main turn: the request with the most
// tools[] entries (a hook's own call typically has none) wins; ties break toward the larger
// body (bigger system/instructions payload). Deterministic and simple -- not a classifier.
function pickPrimaryBody(bodies) {
  if (!bodies.length) return null;
  let best = bodies[0];
  let bestScore = [Array.isArray(best.tools) ? best.tools.length : 0, JSON.stringify(best).length];
  for (let i = 1; i < bodies.length; i++) {
    const candidate = bodies[i];
    const score = [Array.isArray(candidate.tools) ? candidate.tools.length : 0, JSON.stringify(candidate).length];
    if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

// Spawns `claudeBin args` with `cwd`/`env`, listening on an ephemeral loopback port that
// `env.ANTHROPIC_BASE_URL` is pointed at, records every request body the process (or a hook it
// runs) sends during its lifetime, answers each with a canned end_turn message, and closes the
// sink once the child is done -- which is once the main turn's body has been captured
// (a tool-bearing request, the same criterion pickPrimaryBody() uses): the child is SIGTERMed
// then, so the result reports the measurement (timedOut:false) instead of whatever the CLI's own
// shutdown costs. `body` is pickPrimaryBody()'s pick among everything captured;
// `bodies` carries all of them for callers that want to inspect the rest. Never rejects for
// expected outcomes (nonzero exit, timeout) -- always resolves {exitCode, timedOut, body,
// bodies, stderrTail, pid} so callers can map exit codes themselves. On timeout: SIGTERM, then
// SIGKILL after 2s, and the sink is always closed before resolving -- no orphaned child, no
// leaked listener.
function runCapture({ claudeBin, args = [], cwd = '', env = {}, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const capturedBodies = [];
    let sinkClosed = false;
    let timedOutFlag = false;
    // The measurement is the
    // captured request body -- nothing the CLI does after posting it (MCP teardown, hooks,
    // a slow exit) is measured. So the main turn's captured body ends the capture.
    let captureDone = false;
    const stderrChunks = [];
    let watchdog = null;
    let killTimer = null;
    let backstop = null;
    let child = null;

    const closeSink = () => {
      if (sinkClosed) return;
      sinkClosed = true;
      try {
        server.close();
      } catch {
        /* expected: server already closing/closed */
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      clearTimeout(killTimer);
      clearTimeout(backstop);
      closeSink();
      resolve({ ...result, bodies: capturedBodies, body: pickPrimaryBody(capturedBodies) });
    };

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* expected: non-JSON/empty body from a misbehaving fake binary in a test */
        }
        if (body !== null) capturedBodies.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(CANNED_RESPONSE));
        // The MAIN TURN's body is the measurement -- the same criterion pickPrimaryBody()
        // uses. A tool-less body (a SessionStart hook's own model call, which inherits this
        // sink's ANTHROPIC_BASE_URL and races the main turn) is recorded and answered, but the
        // capture keeps waiting for the tool-bearing request; an unparsed body never counts.
        // The watchdog below stays the hang guard for a CLI that never posts a main turn.
        if (!captureDone && Array.isArray(body?.tools) && body.tools.length > 0) {
          captureDone = true;
          if (child) {
            try {
              child.kill('SIGTERM');
            } catch {
              /* expected: already exited */
            }
          }
        }
      });
    });

    server.on('error', (error) => {
      finish({ exitCode: 1, timedOut: false, stderrTail: `sink error: ${error.message}`, pid: null });
    });

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const childEnv = { ...env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` };
      try {
        // PATH rebuilt from the sandbox allow-list; no-prompt/no-browser knobs avoid the CLI prompt
        // knobs, credential tokens removed. HOME stays the caller's real HOME (the
        // measurement is the real context floor) and the loopback ANTHROPIC_BASE_URL sink
        // above is preserved -- the builder never touches it.
        child = spawn(claudeBin, args, { cwd, env: buildSandboxCliEnv({ baseEnv: childEnv }), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        finish({ exitCode: 1, timedOut: false, stderrTail: `spawn error: ${error.message}`, pid: null });
        return;
      }
      const pid = child.pid;
      child.stdout.on('data', () => {});
      child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
      child.on('error', (error) => {
        finish({ exitCode: 1, timedOut: false, stderrTail: `child error: ${error.message}`, pid });
      });
      child.on('exit', (code) => {
        if (timedOutFlag) {
          // Give the OS a brief moment to finish reaping so a caller's process.kill(pid, 0)
          // right after we resolve reliably observes ESRCH.
          setTimeout(() => {
            finish({ exitCode: 5, timedOut: true, stderrTail: tailBuffer(stderrChunks), pid });
          }, 50);
          return;
        }
        // The capture already succeeded, so a nonzero/odd exit code from the
        // SIGTERM we sent is not a measurement failure -- report the capture.
        if (captureDone) {
          finish({ exitCode: 0, timedOut: false, stderrTail: tailBuffer(stderrChunks), pid });
          return;
        }
        finish({ exitCode: code == null ? 1 : code, timedOut: false, stderrTail: tailBuffer(stderrChunks), pid });
      });

      watchdog = setTimeout(() => {
        timedOutFlag = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* expected: already exited */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* expected: already exited */
          }
        }, 2000);
        // Backstop in case neither signal produces an 'exit' event (pathological/unkillable
        // child) -- still resolves rather than hanging the caller forever.
        backstop = setTimeout(() => {
          finish({ exitCode: 5, timedOut: true, stderrTail: tailBuffer(stderrChunks), pid });
        }, 2500);
      }, timeoutMs);
    });
  });
}

// ---------------------------------------------------------------------------
// compareToBaseline (ratchet)
// ---------------------------------------------------------------------------

function compareToBaseline(report, baseline, profile) {
  const ceilingEntry = baseline && baseline.claude && baseline.claude[profile];
  if (!ceilingEntry || typeof ceilingEntry.tokensEst !== 'number') {
    return { exitCode: 4, reason: 'missing_baseline', ceiling: null, measured: report ? report.tokensEst : null };
  }
  const ceiling = ceilingEntry.tokensEst * 1.05;
  const measured = report && typeof report.tokensEst === 'number' ? report.tokensEst : Infinity;
  if (measured > ceiling) return { exitCode: 3, reason: 'over_ceiling', ceiling, measured };
  return { exitCode: 0, reason: 'ok', ceiling, measured };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function resolveClaudeBinary(overridePath) {
  if (overridePath) return overridePath;
  // The platform seam's `where` replaces the spawned `which`; the return contract
  // (a found absolute path, else the bare name) is unchanged.
  try {
    const out = String(whereOnPath('claude') || '').trim();
    if (out) return out;
  } catch {
    /* expected: claude not on PATH -- caller decides whether that's fatal */
  }
  return 'claude';
}

function runMcpCensusJson() {
  const censusPath = path.join(__dirname, 'mcp-census.js');
  const out = execFileSync(process.execPath, [censusPath, '--json'], { encoding: 'utf8', timeout: 10000 });
  return JSON.parse(out);
}

// The gate phase spawns the real `claude`
// CLI with HOME deliberately unchanged, so every run wrote a transcript into the live
// ~/.claude/projects and the live usage ledger ingested it (stray model-'x' rows plus stray
// transcripts in the session history). `--no-session-persistence` ("Don't
// save sessions to disk"; print mode only) suppresses the transcript, and the measurement itself
// comes from the captured request body (runCapture) / the report on stdout -- never from the
// transcript -- so nothing downstream reads it. Pure builder so the flag's presence/absence is
// testable without a spawn.
function buildClaudeRunArgs({ mcpArgs = [], supportsNoSessionPersistence = false } = {}) {
  const args = [...mcpArgs, '-p', 'reply ok', '--output-format', 'json'];
  if (supportsNoSessionPersistence) args.push('--no-session-persistence');
  return args;
}

// Probe `--help` once (same 5 s timeout and try/catch disposition style as the
// `--version` availability probe in main()) and only add the flag when the CLI lists it -- an
// older CLI without the flag must keep today's argv rather than fail to launch.
function probeSupportsNoSessionPersistence(claudeBin) {
  try {
    const help = execFileSync(claudeBin, ['--help'], { encoding: 'utf8', timeout: 5000 });
    return /(?:^|\s)--no-session-persistence\b/m.test(help);
  } catch {
    /* expected: claude not on PATH, or --help unsupported/failed -- treat the flag as
       unsupported and fall back to today's argv (the run still measures; an older CLI simply
       keeps writing its transcript). */
    return false;
  }
}

function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    profile: 'core',
    json: '',
    check: false,
    keepCapture: '',
    claudeBin: '',
    noRss: false,
    homeDir: homeDir(),
    baseline: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cwd') options.cwd = argv[++i];
    else if (arg === '--profile') options.profile = argv[++i];
    else if (arg === '--json') options.json = argv[++i];
    else if (arg === '--check') options.check = true;
    else if (arg === '--keep-capture') options.keepCapture = argv[++i];
    else if (arg === '--claude-bin') options.claudeBin = argv[++i];
    else if (arg === '--no-rss') options.noRss = true;
    else if (arg === '--home') options.homeDir = argv[++i];
    else if (arg === '--baseline') options.baseline = argv[++i];
    else if (arg === '--no-record') options.noRecord = true;
  }
  return options;
}

// After a successful capture, also persist the measured floor to
// the fixed per-(cwd,profile) path the GET /api/context-budget route reads (recordPathFor,
// shared with lib/context-budget-record.js so the writer and reader can never disagree on
// the path). Best-effort -- a write failure never fails the measurement itself.
function writeContextBudgetRecord({ homeDir, cwd, profile, tokensEst }) {
  const recordPath = recordPathFor({ homeDir, cwd, profile });
  try {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, JSON.stringify({ tokensEst, measuredAt: Date.now(), profile, cwd: path.resolve(cwd) }, null, 2));
  } catch (error) {
    process.stderr.write(`[context-budget] could not write record: ${error.message}\n`);
  }
}

function defaultBaselinePath() {
  return path.join(__dirname, '..', 'lint', 'context-budget-baseline.json');
}

// stdout/JSON never carry prompt text, tool descriptions, or token content -- only sizes and
// names. Keep this the ONLY place that prints the report.
function printReport(report) {
  const claude = report.claude || {};
  console.log(`\n=== context-budget — cwd=${report.cwd} profile=${report.profile} ===\n`);
  if (claude.skippedReason) {
    console.log(`claude: skipped (${claude.skippedReason})`);
  } else if (claude.tokensEst != null) {
    console.log(`claude tokensEst: ${claude.tokensEst}  (tools ${claude.tools.bytes}B, system ${claude.system.bytes}B, instructions ${claude.instructions.bytes}B)`);
    console.log(`claude mcp: connected=${(claude.mcp && claude.mcp.connected || []).join(',') || '(none)'}  failed=${(claude.mcp && claude.mcp.failed || []).join(',') || '(none)'}`);
    if (claude.mcp && claude.mcp.suggestedDisable) console.log(`suggested disabledMcpServers: ${claude.mcp.suggestedDisable}`);
    if (claude.skills) console.log(`skills (disk): ${claude.skills.count} files, ${claude.skills.bytes}B`);
    if (claude.agents) console.log(`agents (disk): ${claude.agents.count} files, ${claude.agents.bytes}B`);
  }
  if (report.interactiveExtraEst != null) console.log(`interactiveExtraEst (skills+agents, disk-only): ${report.interactiveExtraEst} tok`);
  const codex = report.codex;
  if (codex) {
    console.log(`codex firstTurnInputTokens: ${codex.firstTurnInputTokens}  cachedTokens: ${codex.cachedTokens}  cwdMatched: ${codex.cwdMatched}`);
  } else {
    console.log('codex: no rollout found');
  }
  if (report.rss) console.log(`rss: ${JSON.stringify(report.rss.grandTotalKB != null ? { grandTotalKB: report.rss.grandTotalKB } : {})}`);
  else if (report.rssReason) console.log(`rss: skipped (${report.rssReason})`);
  console.log('');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!MCP_PROFILES.includes(options.profile)) {
    process.stderr.write(`[context-budget] unknown --profile ${options.profile} (expected ${MCP_PROFILES.join('|')})\n`);
    process.exitCode = 1;
    return;
  }
  const cwd = path.resolve(options.cwd);
  const homeDir = options.homeDir;
  const claudeBin = resolveClaudeBinary(options.claudeBin);

  let claudeAvailable = true;
  try {
    execFileSync(claudeBin, ['--version'], { stdio: 'ignore', timeout: 5000 });
  } catch {
    /* expected: claude not on PATH, or --version unsupported -- treated as unavailable */
    claudeAvailable = false;
  }

  let claude = { skippedReason: 'claude binary not found on PATH' };
  let timedOut = false;

  if (claudeAvailable) {
    const mcpArgs = buildClaudeMcpArgs(options.profile, { homeDir, cwd });
    // Probe the flag once (same style as the --version probe above) so an older CLI
    // keeps today's argv and a current one stops writing a transcript into the live history.
    const args = buildClaudeRunArgs({
      mcpArgs,
      supportsNoSessionPersistence: probeSupportsNoSessionPersistence(claudeBin),
    });
    const env = {
      ...process.env,
      ANTHROPIC_AUTH_TOKEN: 'budget',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
    };
    const result = await runCapture({ claudeBin, args, cwd, env, timeoutMs: CAPTURE_HANG_GUARD_MS });
    timedOut = Boolean(result.timedOut);
    if (result.body) {
      claude = parseCapturedBody(result.body);
      claude.mcp = computeMcpStatus({ homeDir, cwd, profile: options.profile, toolsByServer: claude.tools.byServer });
      claude.skills = measureSkillsFromDisk(homeDir);
      claude.agents = measureAgentsFromDisk(homeDir);
      if (options.keepCapture) {
        try {
          fs.writeFileSync(options.keepCapture, JSON.stringify(result.body, null, 2));
        } catch (error) {
          process.stderr.write(`[context-budget] could not write --keep-capture: ${error.message}\n`);
        }
      }
    } else {
      claude = { skippedReason: timedOut ? 'capture timed out' : `no capture (exit ${result.exitCode}): ${result.stderrTail || ''}` };
    }
  }

  const codex = readCodexFloor({ homeDir, cwd });

  let rss = null;
  let rssReason = null;
  if (!options.noRss) {
    try {
      rss = runMcpCensusJson();
    } catch (error) {
      rssReason = error.message;
    }
  } else {
    rssReason = 'skipped (--no-rss)';
  }

  const skills = claude.skills || measureSkillsFromDisk(homeDir);
  const agents = claude.agents || measureAgentsFromDisk(homeDir);
  const interactiveExtraEst = Math.round((skills.bytes + agents.bytes) / BYTES_PER_TOKEN_ESTIMATE);

  const report = { cwd, profile: options.profile, claude, codex, rss, rssReason, interactiveExtraEst };

  if (!options.noRecord && typeof claude.tokensEst === 'number') {
    writeContextBudgetRecord({ homeDir, cwd, profile: options.profile, tokensEst: claude.tokensEst });
  }

  if (options.json) {
    try {
      fs.writeFileSync(options.json, JSON.stringify(report, null, 2));
    } catch (error) {
      process.stderr.write(`[context-budget] could not write --json: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
  }

  printReport(report);

  if (timedOut) {
    process.exitCode = 5;
    return;
  }

  if (options.check) {
    const baselinePath = options.baseline || defaultBaselinePath();
    let baseline = null;
    try {
      baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    } catch {
      /* expected: baseline not created yet -- compareToBaseline reports missing_baseline */
      baseline = null;
    }
    const comparison = compareToBaseline(claude, baseline, options.profile);
    if (comparison.exitCode === 4) {
      process.stderr.write(`[context-budget] --check: no baseline for profile '${options.profile}' at ${baselinePath}. Create one from a real run.\n`);
    } else if (comparison.exitCode === 3) {
      process.stderr.write(`[context-budget] --check: measured ${comparison.measured} tokensEst exceeds ceiling ${comparison.ceiling} for profile '${options.profile}'.\n`);
    }
    process.exitCode = comparison.exitCode;
    return;
  }

  process.exitCode = 0;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[context-budget] fatal: ${error && error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  BYTES_PER_TOKEN_ESTIMATE,
  parseCapturedBody,
  summarizeTools,
  findInstructionFiles,
  computeConfiguredMcpServers,
  computeMcpStatus,
  measureSkillsFromDisk,
  measureAgentsFromDisk,
  readCodexFloor,
  compareToBaseline,
  runCapture,
  pickPrimaryBody,
  resolveClaudeBinary,
  parseArgs,
  writeContextBudgetRecord,
  buildClaudeRunArgs,
  probeSupportsNoSessionPersistence,
};
