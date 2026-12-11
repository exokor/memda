'use strict';

// Test plan for the ONE command-word agent detector.
//
// It pins: the table through BOTH entry points (the UMD module and the
// lib/agent-capabilities re-export), the old-vs-new differential over every `cmd:` literal in
// tests/**, the abuse cases, the conversions, the preset agreement, and the
// source scan for a re-introduced hand-rolled chain.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const ROOT = path.join(__dirname, '..');
const AgentCommand = require('../public/js/agent-command');
const { detectAgentType: detectViaCapabilities } = require('../lib/agent-capabilities');
const { detectPresetId, PRESETS } = require('../lib/agent-presets');

const SERVER_SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const PRESETS_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'agent-presets.js'), 'utf8');
const S3_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'create', 'resolve-launch-params.js'), 'utf8');

// Client sites.
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const MOBILE_HTML = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');
const STREAM_VIEW_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stream-view.js'), 'utf8');
const PROMPTS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'prompts.js'), 'utf8');
const SESSION_SEARCH_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'session-search-utils.js'), 'utf8');
const SessionSearchUtils = require('../public/js/session-search-utils');

// [input, expected, why].
const TABLE = [
  ['/private/tmp/claude-501/x/opencode', 'opencode', 'opencode command'],
  ['/Users/example-me/opencode-tools/claude --resume abc', 'claude', 'the reorder alternative would fail this'],
  ['/Users/example-me/.codex/bin/claude', 'claude', 'word beats the codex substring'],
  ["'/Users/example-me/My Tools/opencode' --session s", 'opencode', 'quoted token'],
  ['env FOO=1 opencode', 'opencode', 'wrapper: env'],
  ['npx -y opencode-ai', 'opencode', 'wrapper: npx'],
  ['bunx @opencode/cli', 'opencode', 'wrapper: bunx; basename `cli` falls back to the chain'],
  ['/opt/homebrew/bin/opencode-darwin-arm64', 'opencode', 'token suffix'],
  ['cursor-agent', 'cursor', 'alias order'],
  ['/x/claude/cursor-agent', 'cursor', 'alias order'],
  ['/opt/claude-tools/dsh', 'dsh', 'unchanged'],
  ['claude -p dsh', 'claude', 'an argument is not the command word'],
  ['/x/dshell', null, 'unchanged'],
  ['claude-code', 'claude', 'label-shaped input'],
  ['Claude Code', 'claude', 'label-shaped input'],
  ['memda', 'memda', 'label-shaped input'],
  ['memda', 'memda', 'label-shaped input'],
  ['node /x/@deepseek-ai/dsh/lib/bin.js', null, 'fallback preserved (the chain result)'],
  ['bash', null, 'no agent'],
  ['/bin/zsh', null, 'no agent'],
  ['', null, 'no agent'],
  [null, null, 'no agent'],
  ['/Users/example-claude/bin/codex', 'codex', 'home dir name'],
  ['/home/x/gemini-stuff/opencode', 'opencode', 'parent dir name'],
];

// The inputs where the NEW detector must differ from the OLD chain, i.e. the ones whose
// command word names an agent other than the first substring hit. Both are asserted below.
const EXPECTED_CHANGED = [
  '/private/tmp/claude-501/x/opencode',
  '/x/claude/cursor-agent',
  '/Users/example-claude/bin/codex',
  '/home/x/gemini-stuff/opencode',
];

// The OLD lib/agent-capabilities.js:258-274 body, inlined so the differential is real.
function oldDetect(cmd) {
  if (!cmd) return null;
  const s = String(cmd).toLowerCase();
  if (/^(?:\S*\/)?dsh(?:\s|$)/.test(s)) return 'dsh';
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex')) return 'codex';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('opencode') || s.includes('open-code')) return 'opencode';
  if (s.includes('cursor')) return 'cursor';
  if (s === 'memda' || s.includes('memda') || s.includes('memda')) return 'memda';
  return null;
}

const ALLOWED_RESULTS = new Set([null, 'dsh', 'claude', 'codex', 'gemini', 'opencode', 'cursor', 'memda']);

const CHAIN_PATTERNS = [
  ["includes('claude')", /includes\('claude'\)/],
  ["includes('codex')", /includes\('codex'\)/],
  ["includes('opencode')", /includes\('opencode'\)/],
];

// --- helpers -----------------------------------------------------------------------------------

function walkJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Index of the `}` that closes the `{` at openIndex, skipping strings, comments and simple regex
// literals. Returns -1 when unbalanced.
function balancedEnd(src, openIndex) {
  let depth = 0;
  let canStartRegex = true;
  for (let i = openIndex; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (ch === '/' && next === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (ch === '/' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && (inClass || src[j] !== '/')) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '\n') break;
        j += 1;
      }
      i = j;
      canStartRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === ch) break;
        j += 1;
      }
      i = j;
      canStartRegex = false;
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return i; }
    canStartRegex = /[=(,:[!&|?{};+\-*%^~<>]/.test(ch);
  }
  return -1;
}

function extractFunction(src, name) {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `function ${name} not found`);
  const open = src.indexOf('{', start);
  const end = balancedEnd(src, open);
  assert.ok(end > open, `unbalanced body for ${name}`);
  return src.slice(start, end + 1);
}

// Every function body (declaration, named expression, arrow) in `src`, as source text.
function functionBodies(src) {
  const bodies = [];
  const re = /(?:function\s*[A-Za-z0-9_$]*\s*\([^)]*\)|(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>)\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1;
    const end = balancedEnd(src, open);
    if (end > open) bodies.push({ start: m.index, text: src.slice(open, end + 1) });
  }
  return bodies;
}

function bodiesHoldingAChain(src) {
  const hits = [];
  for (const body of functionBodies(src)) {
    const matched = CHAIN_PATTERNS.filter(([, re]) => re.test(body.text));
    if (matched.length >= 2) hits.push({ offset: body.start, patterns: matched.map(([label]) => label) });
  }
  return hits;
}

function collectFixtureCmdLiterals() {
  const found = new Set();
  const re = /cmd\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const file of walkJs(path.join(ROOT, 'tests'))) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(src))) found.add(m[2].replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c)));
  }
  return [...found];
}

// --- Client helpers -----------------------------------------------------------------------

// Every function body in `src` that carries a name (declaration or named arrow), with the name.
function functionBodiesNamed(src) {
  const bodies = [];
  const re = /function\s*([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{|(?:\([^)]*\)|([A-Za-z0-9_$]+))\s*=>\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1;
    const end = balancedEnd(src, open);
    if (end > open) bodies.push({ name: m[1] || m[2] || '', start: m.index, text: src.slice(open, end + 1) });
  }
  return bodies;
}

// The inline (no `src=`) script bodies of an HTML page, in document order.
function inlineScripts(html) {
  const out = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

// The `src` attribute of every <script src=...>, in document order.
function scriptSrcs(html) {
  return [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
}

// Index of the first <script src> whose basename is `file` (query string ignored).
function orderOf(srcs, file) {
  const i = srcs.findIndex((s) => s.split('?')[0].split('/').pop() === file);
  assert.ok(i >= 0, `no <script src> for ${file}`);
  return i;
}

// Runs a client function extracted from a source text against the REAL shared module, so the test
// exercises the shipped code rather than a re-typed copy of it.
function runClientFunction(src, name, extra = {}) {
  const fnSrc = extractFunction(src, name);
  const context = { window: { CtmAgentCommand: AgentCommand }, ...extra };
  vm.runInNewContext(`${fnSrc}\nthis.fn = ${name};`, context);
  return context.fn;
}

// --- tests -------------------------------------------------------------------------------------

describe('agent-command detector', () => {
  it('every table row resolves the same through the UMD module and lib/agent-capabilities', () => {
    for (const [input, expected, why] of TABLE) {
      assert.equal(AgentCommand.detectAgentType(input), expected, `agent-command ${JSON.stringify(input)} (${why})`);
      assert.equal(detectViaCapabilities(input), expected, `agent-capabilities ${JSON.stringify(input)} (${why})`);
      assert.equal(AgentCommand.detectAgentType(input), detectViaCapabilities(input), `entry points disagree for ${JSON.stringify(input)}`);
    }
  });

  it('the module is a UMD export with the four documented members', () => {
    assert.equal(typeof AgentCommand.detectAgentType, 'function');
    assert.equal(typeof AgentCommand.agentTypeFromCommandWord, 'function');
    assert.equal(typeof AgentCommand.commandWord, 'function');
    assert.ok(Array.isArray(AgentCommand.AGENT_WORDS));
  });
});

describe('differential meta-test', () => {
  it('the new detector differs from the OLD chain exactly on the word-decided inputs', () => {
    const fixtures = collectFixtureCmdLiterals();
    assert.ok(fixtures.length > 0, 'expected to collect cmd: literals from tests/**');
    const inputs = new Set(fixtures);
    for (const [input] of TABLE) if (typeof input === 'string') inputs.add(input);

    const changed = [];
    for (const input of inputs) {
      const before = oldDetect(input);
      const after = AgentCommand.detectAgentType(input);
      if (before !== after) {
        changed.push(input);
        // Every changed input is decided by a command word that NAMES an agent — that is the rule.
        assert.ok(AgentCommand.agentTypeFromCommandWord(input), `changed input has no agent command word: ${JSON.stringify(input)}`);
      }
    }
    assert.deepEqual(changed.sort(), [...EXPECTED_CHANGED].sort());
  });

  it('the fallback chain is preserved: unknown-shaped commands still resolve as before', () => {
    for (const input of ['node /x/@deepseek-ai/dsh/lib/bin.js', 'printf ok; codex --help', 'rg -n wrapToWidth lib', 'bash']) {
      assert.equal(AgentCommand.detectAgentType(input), oldDetect(input), input);
    }
  });
});

describe('abuse cases', () => {
  it('degenerate inputs terminate, never throw, and stay in the allowed result set', (t) => {
    const cases = [
      ['10k-char command', 'a'.repeat(10000)],
      ['2000 tokens', Array.from({ length: 2000 }, (_, i) => `tok${i}`).join(' ')],
      ['unmatched quote', "'/Users/example-me/My Tools/opencode"],
      ['only env assigns', 'env A=1 B=2'],
      ['only wrappers', 'npx bunx node'],
    ];
    const started = performance.now();
    for (const [label, input] of cases) {
      let first;
      assert.doesNotThrow(() => { first = AgentCommand.detectAgentType(input); }, label);
      assert.ok(ALLOWED_RESULTS.has(first), `${label}: ${String(first)} is outside ${JSON.stringify([...ALLOWED_RESULTS])}`);
      assert.equal(AgentCommand.detectAgentType(input), first, `${label} is not deterministic`);
    }
    // The corpus is pathological but bounded: a 10k single-token command and a 2000-token command
    // both resolve to null (no agent word), which a loop or an early drop in the tokenizer breaks.
    assert.equal(AgentCommand.detectAgentType('a'.repeat(10000)), null);
    assert.equal(AgentCommand.detectAgentType(Array.from({ length: 2000 }, (_, i) => `tok${i}`).join(' ')), null);
    // Evidence, never a verdict: tools/test-timing-lint.js TM-2 forbids a wall-clock *budget* in the
    // unit tier (its TM-2 and KEEP ceilings are both full), so the elapsed time is a diagnostic and
    // the file's hang guard owns a true hang. The measured budget for the set is 50 ms.
    const elapsed = performance.now() - started;
    t.diagnostic(`abuse corpus: ${cases.length} inputs, ${elapsed.toFixed(1)} ms (design budget 50 ms)`);
  });
});

describe('server sites', () => {
  it("_providerIdFromCmd('/private/tmp/claude-501/x/opencode') is 'opencode'", () => {
    const mapDecl = SERVER_SRC.match(/const PROVIDER_ID_BY_AGENT = \{[^}]*\};/);
    assert.ok(mapDecl, 'PROVIDER_ID_BY_AGENT map not found in server.js');
    const context = { detectAgentType: AgentCommand.detectAgentType };
    vm.runInNewContext(`${mapDecl[0]}\n${extractFunction(SERVER_SRC, '_providerIdFromCmd')}\nthis.fn = _providerIdFromCmd;`, context);
    const fn = context.fn;
    assert.equal(fn('/private/tmp/claude-501/x/opencode'), 'opencode');
    assert.equal(fn('/Users/example-claude/bin/codex'), 'codex');
    assert.equal(fn('claude --resume abc'), 'claude-code');
    assert.equal(fn('gemini'), 'gemini');
    assert.equal(fn('cursor-agent'), 'cursor');
    assert.equal(fn('opencode run .'), 'opencode');
    assert.equal(fn('/opt/claude-tools/dsh'), 'dsh');
    // Kept fallbacks.
    assert.equal(fn('cline'), 'cline');
    assert.equal(fn('memda --serve'), 'shell');
    assert.equal(fn('bash'), 'shell');
    assert.equal(fn(''), '');
  });

  it("the default title for an opencode command is 'OpenCode' (source text)", () => {
    const mapMatch = S3_SRC.match(/const AGENT_TITLE = (\{[^}]*\});/);
    assert.ok(mapMatch, 'AGENT_TITLE map not found in resolve-launch-params.js');
    const AGENT_TITLE = vm.runInNewContext(`(${mapMatch[1]})`);
    assert.equal(AGENT_TITLE[AgentCommand.detectAgentType('/private/tmp/claude-501/x/opencode')], 'OpenCode');
    assert.equal(AGENT_TITLE[AgentCommand.detectAgentType('codex resume xyz')], 'Codex');
    assert.equal(AGENT_TITLE[AgentCommand.detectAgentType('/opt/claude-tools/dsh')], 'DeepSeek Harness');
    // memda/shell have no title entry (still `Shell: <cwd>`), and the aider fallback stays.
    assert.equal(AGENT_TITLE.memda, undefined);
    assert.equal(AGENT_TITLE.shell, undefined);
    assert.match(S3_SRC, /cmd\.includes\('aider'\) \? 'Aider' : null/);
    assert.doesNotMatch(S3_SRC, /cmd\.includes\('claude'\) \? 'Claude Code'/);
  });

  it('no converted file keeps an includes(...) agent chain; fallbacks remain', () => {
    for (const rel of [
      'server.js',
      'lib/create/resolve-launch-params.js',
      'lib/agent-presets.js',
      'lib/session-create/provider-process.js',
      'lib/session-jobs.js',
    ]) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const [label, re] of CHAIN_PATTERNS) {
        assert.doesNotMatch(src, re, `${rel} still contains ${label}`);
      }
    }
    assert.match(SERVER_SRC, /s\.includes\('cline'\)\) return 'cline';/);
    assert.match(SERVER_SRC, /return 'shell';/);
    assert.match(S3_SRC, /cmd\.includes\('aider'\)/);
  });
});

describe('presets', () => {
  it('agentTypeFromCommandWord agrees with each preset on its own bare name', () => {
    const mapMatch = PRESETS_SRC.match(/const PRESET_BY_AGENT = (\{[^}]*\});/);
    assert.ok(mapMatch, 'PRESET_BY_AGENT map not found in lib/agent-presets.js');
    const PRESET_BY_AGENT = vm.runInNewContext(`(${mapMatch[1]})`);
    const bare = { 'claude-code': 'claude', codex: 'codex', 'gemini-cli': 'gemini', opencode: 'opencode', cursor: 'cursor-agent' };
    const seen = [];
    for (const presetId of Object.keys(PRESETS)) {
      const name = bare[presetId];
      assert.ok(name, `no bare name registered for preset ${presetId}`);
      const type = AgentCommand.agentTypeFromCommandWord(name);
      assert.ok(type, `${name} must name an agent`);
      assert.equal(PRESET_BY_AGENT[type], presetId, `${name} -> ${type} must map to preset ${presetId}`);
      assert.equal(detectPresetId(name), presetId, `detectPresetId(${name})`);
      seen.push(presetId);
    }
    assert.deepEqual(seen.sort(), ['claude-code', 'codex', 'cursor', 'gemini-cli', 'opencode']);
    // The detector's types reach the presets for the real command shapes too.
    assert.equal(detectPresetId('/private/tmp/claude-501/x/opencode'), 'opencode');
    assert.equal(detectPresetId('/Users/example-me/opencode-tools/claude --resume abc'), 'claude-code');
    assert.equal(detectPresetId('dsh'), null);
    assert.equal(detectPresetId('/bin/zsh'), null);
  });
});

describe('source scan', () => {
  const ALLOWED = new Set(['lib/worker-terminal-output.js']);

  // Extension (client sites). Allowed files = the extension sites (a different question) and
  // the conversion sites whose converted function keeps the substring chain as its documented fallback.
  // activeSessionFallbackLabel was converted. The one remaining allowed site
  // tests an ARRAY of agent-type values, not a command string (a type -> provider map):
  //   public/index.html `recentSessionAgentProviderFallback` (agent-type ARRAY -> provider)
  const CLIENT_ALLOWED_FILES = new Set([
    'public/js/agent-command.js',
    'public/js/session-search-utils.js',
    'public/js/terminal/runtime-09.js',
  ]);
  const CLIENT_ALLOWED_SITES = new Set([
    'public/index.html:recentSessionAgentProviderFallback',
  ]);

  function clientChainHits() {
    const hits = [];
    for (const file of walkJs(path.join(ROOT, 'public', 'js'))) {
      const rel = path.relative(ROOT, file);
      if (CLIENT_ALLOWED_FILES.has(rel)) continue;
      for (const hit of bodiesHoldingAChain(fs.readFileSync(file, 'utf8'))) {
        hits.push(`${rel}@${hit.offset}: ${hit.patterns.join(' + ')}`);
      }
    }
    for (const script of inlineScripts(INDEX_HTML)) {
      for (const body of functionBodiesNamed(script)) {
        const matched = CHAIN_PATTERNS.filter(([, re]) => re.test(body.text));
        if (matched.length < 2) continue;
        const key = `public/index.html:${body.name}`;
        if (CLIENT_ALLOWED_SITES.has(key)) continue;
        hits.push(`${key}: ${matched.map(([label]) => label).join(' + ')}`);
      }
    }
    return hits;
  }

  it('no server/lib function body holds two or more of the agent-substring chain tests', () => {
    const files = [path.join(ROOT, 'server.js'), ...walkJs(path.join(ROOT, 'lib'))];
    const violations = [];
    for (const file of files) {
      const rel = path.relative(ROOT, file);
      if (ALLOWED.has(rel) || rel === 'public/js/agent-command.js') continue;
      for (const hit of bodiesHoldingAChain(fs.readFileSync(file, 'utf8'))) {
        violations.push(`${rel}@${hit.offset}: ${hit.patterns.join(' + ')}`);
      }
    }
    assert.deepEqual(violations, [], `a hand-rolled command-to-agent chain reappeared:\n${violations.join('\n')}`);
  });

  it('no client file or public/index.html inline script holds two or more of the chain tests', () => {
    const violations = clientChainHits();
    assert.deepEqual(violations, [], `a hand-rolled client command-to-agent chain reappeared:\n${violations.join('\n')}`);
  });

  it('the scanner is not vacuous: it flags a synthetic two-pattern function', () => {
    const bad = "function f(cmd){ if (cmd.includes('claude')) return 'claude'; if (cmd.includes('codex')) return 'codex'; return null; }";
    assert.equal(bodiesHoldingAChain(bad).length, 1);
    const good = "function f(cmd){ if (cmd.includes('claude')) return 'claude'; return null; }";
    assert.equal(bodiesHoldingAChain(good).length, 0);
  });

  it('the client scanner is not vacuous: it names the offending function', () => {
    const bad = "function grepAgent(cmd){ if (cmd.includes('claude')) return 'claude'; if (cmd.includes('codex')) return 'codex'; return null; }";
    const hits = functionBodiesNamed(bad).filter((b) => CHAIN_PATTERNS.filter(([, re]) => re.test(b.text)).length >= 2);
    assert.deepEqual(hits.map((h) => h.name), ['grepAgent']);
    // ... and the index.html inline scan really has script bodies to walk.
    const inline = inlineScripts(INDEX_HTML);
    assert.ok(inline.length >= 1, 'public/index.html has no inline <script> body to scan');
    assert.ok(inline.some((s) => s.includes('_clientDetectAgentType')), 'this site is not in an inline script');
  });
});

describe('client sites', () => {
  it("_clientDetectAgentType's body is exactly one delegating statement", () => {
    const body = extractFunction(INDEX_HTML, '_clientDetectAgentType');
    const inner = body.slice(body.indexOf('{') + 1, body.lastIndexOf('}'));
    assert.match(inner.trim(), /^return (?:window\.)?CtmAgentCommand\.detectAgentType\(cmd\);$/);
    assert.equal((inner.match(/;/g) || []).length, 1, `body must be one statement, got:\n${inner}`);
    // The other leading comment was the local-echo overlay block's ("// Local echo overlay
    // (an xterm zero-lag input fix). ... Enabled per-session by agent type."); It was deleted
    // with the overlay, so this pin follows the
    // surviving section banner instead. The function name and its own comment are still kept.
    assert.match(INDEX_HTML, /\/\/ --- Terminal Management ---[\s\S]{0,200}?function _clientDetectAgentType\(cmd\) \{/);
  });

  it('the client delegate resolves every table row, including /opt/claude-tools/dsh', () => {
    const fn = runClientFunction(INDEX_HTML, '_clientDetectAgentType');
    for (const [input, expected, why] of TABLE) {
      assert.equal(fn(input), expected, `client ${JSON.stringify(input)} (${why})`);
      assert.equal(fn(input), AgentCommand.detectAgentType(input), `client/UMD disagree for ${JSON.stringify(input)}`);
    }
    assert.equal(AgentCommand.detectAgentType('/opt/claude-tools/dsh'), 'dsh');
    assert.equal(fn('/opt/claude-tools/dsh'), 'dsh');
  });

  it('detectRecentAgentTypeFromText is word-first, then the old order, and the module loads under Node', () => {
    // The require at the top of the file only resolves if session-search-utils.js really requires
    // ./agent-command under Node; exercise the exported path that runs through it.
    assert.equal(SessionSearchUtils.getRecentSessionAgentType({ cmd: '/x/codex/bin/claude' }), 'claude');
    assert.equal(SessionSearchUtils.getRecentSessionAgentType({ cmd: '/private/tmp/claude-501/x/opencode' }), 'opencode');

    const fn = runClientFunction(SESSION_SEARCH_SRC, 'detectRecentAgentTypeFromText', { AgentCommand });
    assert.equal(fn('/private/tmp/claude-501/x/opencode'), 'opencode');
    assert.equal(fn('/x/codex/bin/claude'), 'claude');
    // plain labels keep their old answers
    assert.equal(fn('Claude Code'), 'claude');
    assert.equal(fn('OpenCode'), 'opencode');
    assert.equal(fn('cursor'), 'cursor');
    // the substring fallbacks still answer for commands whose word names no agent
    assert.equal(fn('bash /opt/tools/gemini-run'), 'gemini');
    assert.equal(fn('bash /opt/tools/memda'), 'memda');
    assert.equal(fn(''), '');
    assert.equal(fn('bash'), '');
  });

  it('the tooltip labels OpenCode and Cursor tabs', () => {
    const label = runClientFunction(STREAM_VIEW_SRC, '_tooltipAgentLabel', {
      _tooltipText: (v) => (v == null ? '' : String(v)),
      _tooltipStatusLabel: (x) => x,
    });
    assert.equal(label({ meta: { cmd: 'opencode run .' } }, null), 'OpenCode');
    assert.equal(label({ meta: { cmd: 'cursor-agent' } }, null), 'Cursor');
    assert.equal(label({ meta: { cmd: '/opt/claude-tools/dsh' } }, null), 'DeepSeek Harness');
    assert.equal(label({ meta: { cmd: 'codex resume' } }, null), 'Codex');
    assert.equal(label({ meta: { cmd: 'gemini -p x' } }, null), 'Gemini');
    assert.equal(label({ meta: { cmd: 'claude --resume abc' } }, null), 'Claude Code');
    // the memda / 'Session' tail is unchanged
    assert.equal(label({ meta: { type: 'memda' } }, null), 'Memda');
    assert.equal(label({ meta: { cmd: 'bash' } }, null), 'Session');
    // an explicit data-agent still wins
    assert.equal(label({}, { dataset: { agent: 'memda' } }), 'Memda');
  });

  it('the send-dropdown icon is the robot glyph exactly for claude and memda', () => {
    const icon = runClientFunction(PROMPTS_SRC, '_sendSessionIcon');
    assert.equal(icon({ cmd: 'claude --resume abc' }), '&#129302;');
    assert.equal(icon({ cmd: 'memda --serve' }), '&#129302;');
    assert.equal(icon({ cmd: '/opt/claude-tools/dsh' }), '&#128187;');
    assert.equal(icon({ cmd: 'codex resume' }), '&#128187;');
    assert.equal(icon({}), '&#128187;');
  });

  it('every page loads agent-command.js before its consumers', () => {
    const desktop = scriptSrcs(INDEX_HTML);
    const dAgent = orderOf(desktop, 'agent-command.js');
    for (const consumer of ['session-search-utils.js', 'stream-view.js', 'prompts.js']) {
      assert.ok(dAgent < orderOf(desktop, consumer), `public/index.html: agent-command.js must load before ${consumer}`);
    }
    const mobile = scriptSrcs(MOBILE_HTML);
    assert.ok(orderOf(mobile, 'agent-command.js') < orderOf(mobile, 'session-search-utils.js'),
      'public/m/index.html: agent-command.js must load before session-search-utils.js');
  });
});
