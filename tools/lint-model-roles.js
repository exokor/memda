#!/usr/bin/env node
'use strict';

// Model-management
// keeps "which model does this call use" in ONE place (packages/agent/llm/model-roles.js) by making
// the ways of bypassing it a commit-time failure. Same CLI/masking shape as
// tools/lint-model-facts.js (shared tools/lib/lint-mask.js, one `file:line R-n excerpt` per finding,
// exit 1 on any finding, `--report` prints the allow-list and always exits 0).
//
//   node tools/lint-model-roles.js            # exit 1 on any finding
//   node tools/lint-model-roles.js --report   # print allow-list + findings, exit 0
//
// Test overrides: LINT_MODEL_ROLES_ROOT scans a fixture tree instead of the repo root; under
// that override the allow-list is EMPTY unless LINT_MODEL_ROLES_ALLOWLIST names a JSON file
// holding an array of entries (so a fixture never trips the real tree's stale checks).
//
// Exemptions are declared beside the files they cover instead of being named here: a file
// plugins/<name>/lint-allowlists.json, or a lint-allowlists.json anywhere under a core scan
// tree, may carry a "lint-model-roles" section with `scanRoots` and `allow` entries written
// relative to that file's own directory. Both are merged into the effective scan roots /
// allow-list under the declaring file's directory prefix, so findings, matching and the stale
// checks keep speaking repo-relative paths. An override allow-list (above) replaces the list
// entirely: discovered `allow` entries are then not merged, though discovered scan roots still
// are. A malformed declaration file is a lint failure naming that file.
//
// Rules:
//   A READ of MEMDA_MODEL / MEMDA_PROVIDER / MEMDA_MODEL_{FAST,BALANCED,QUALITY,COMPLEX} /
//        MEMDA_JOURNAL_NARRATIVE_MODEL through process.env.X, env.X, serverConfig.X, X['..'] or
//        a destructure `{ X } = process.env|env|serverConfig`. (Plain assignments are R-2.)
//   An assignment to process.env.MEMDA_MODEL / MEMDA_PROVIDER, or a string literal that
//        writes those keys (`MEMDA_MODEL=...`, 'MEMDA_PROVIDER=').
//   A string-literal task / taskType / feature in the options of completeForRole,
//        resolveRoleModel, callBackgroundLlm, callClaudeAsync that is neither a TASK_ROLE key
//        nor a role name (loaded from packages/agent/llm/model-roles.js).
//   A quoted model id (claude-*, gpt-*, gemini-*, deepseek-*, kimi-*, glm-*, gemma*) used as
//        a hard-coded model DECISION: right of `||`/`??`, value of a `*model` property, initializer
//        of a `*MODEL*` variable, or 2nd argument of a *Model*/*Provider* call. Regexes, lookup
//        tables, alias lists and display names are not findings.
//   In packages/ctm/public/: a regex/string test for `portkey` against a base URL
//        or header name (portkey.ai, x-portkey-).
//   A model literal in the two delegate skill templates (packages/agent/skills/_templates/
//        delegate-worker/templates/{claude,codex}/SKILL.md): the R-4 model-id shapes or a bare
//        sonnet / opus / haiku / fable / gpt-5.6-terra word. The skill asks Memda which model
//        the lead's delegate pick resolves to; the vendor literals live only in
//        packages/agent/llm/delegate-vendor-default.js. No
//        allow-list: a template with a literal is a finding, a missing template is skipped.
//
// ALLOW_LIST: { rule, path, fn, reason }. `fn` is optional only for path-level R-4 entries.
// An entry whose path is gone, whose fn no longer occurs in that file, or that matched zero
// findings in this run is itself a finding (`STALE allow-list entry ...`).

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('./lib/lint-mask');
const { findFunctionRanges, enclosingFunctionName } = require('./lint-model-facts');
const { readLintSource } = require('./lib/a4-virtual');

const REPO_ROOT = path.resolve(__dirname, '..');
const ROOT_OVERRIDE = process.env.LINT_MODEL_ROLES_ROOT
  ? path.resolve(process.env.LINT_MODEL_ROLES_ROOT)
  : null;

// ---------------------------------------------------------------------------------------
const ALLOW_LIST = [
  // R-1
  { rule: 'R-1', path: 'packages/agent/agent.js', fn: 'seedChatDefaultFromEnv', reason: 'boot seed: the one place the env model/provider is read, to seed the stored chat default once' },
  // Data / catalog / adapter-default homes (path-level)
  // Decision sites, by reason
  { rule: 'R-4', path: 'packages/ctm/lib/background-llm.js', fn: '(module-level)', reason: 'documented local last-ditch model (DEFAULT_LAST_DITCH_MODEL)' },
  { rule: 'R-4', path: 'packages/agent/brain/helper-rules-schema.js', fn: '(module-level)', reason: 'user-changeable kv seed for the exploration hand-off spot-check grader pin (GRADER_MODEL_SEED): the one place the grader model id appears; read back from kv_store, never derived or fallen back from' },
  { rule: 'R-4', path: 'packages/ctm/server/parts/12-golive-preflight.js', fn: 'probeAnthropicOauthProxy', reason: 'provider key/connection test probe: picks a cheap model to verify a key, not a working model' },
  { rule: 'R-4', path: 'packages/ctm/lib/api/setup.js', fn: 'apiSetupTestKey', reason: 'provider key/connection test probe: picks a cheap model to verify a key, not a working model' },
  { rule: 'R-4', path: 'packages/ctm/lib/api/setup-wizard-handlers.js', fn: 'apiSetupDetectGeminiCli', reason: 'provider key/connection test probe: picks a cheap model to verify a key, not a working model' },
  { rule: 'R-4', path: 'packages/agent/llm/ollama-setup.js', fn: 'registerOllamaProvider', reason: 'Ollama summary/shadow tier default' },
  { rule: 'R-4', path: 'packages/agent/llm/provider-detector/parts/01-detect-from.js', fn: 'recommendOllamaModel', reason: 'Ollama summary tier recommendation' },
  { rule: 'R-4', path: 'packages/agent/http/model-admin.js', fn: 'handleModelAdminApi', reason: 'shadow-evaluation config (out of scope for model-management)' },
  { rule: 'R-4', path: 'packages/agent/http/shadow-api.js', fn: 'handleShadowApi', reason: 'shadow-evaluation / training config (out of scope for model-management)' },
  // follow-up set: hard-coded model defaults still to route through roles
  { rule: 'R-4', path: 'packages/ctm/lib/session-create/proxy-route-readiness.js', fn: '(module-level)', reason: 'decision-site literal; to route through roles (follow-up)' },
  { rule: 'R-4', path: 'packages/ctm/public/js/app/models-tab/parts/07.js', fn: '_renderShadowConfigPanel', reason: 'decision-site literal; to route through roles (follow-up)' },
  { rule: 'R-4', path: 'packages/agent/llm/worker-routes-result.js', fn: 'buildWorkerRoutesResult', reason: 'decision-site literal (moved out of mcp-server.js under the file-size freeze); to route through roles (follow-up)' },
  { rule: 'R-4', path: 'packages/agent/llm/delegate-vendor-default.js', fn: '(module-level)', reason: 'VENDOR_DEFAULT: the one constant holding the native sub-agent model per lead agent, the bottom rung of the delegate-model precedence' },
  // Each provider adapter's own default-model constant / probe list
  { rule: 'R-4', path: 'packages/agent/llm/codex-cli.js', reason: 'codex CLI adapter default model constant' },
  { rule: 'R-4', path: 'packages/agent/llm/deepseek.js', reason: 'deepseek adapter default model constant' },
  { rule: 'R-4', path: 'packages/agent/llm/google.js', reason: 'google adapter default model constant' },
  { rule: 'R-4', path: 'packages/agent/llm/mlx/init/01.js', reason: 'mlx adapter default model constants' },
  { rule: 'R-4', path: 'packages/agent/llm/moonshot.js', reason: 'moonshot adapter default model constant' },
  { rule: 'R-4', path: 'packages/agent/llm/ollama/parts/02-response-from.js', reason: 'ollama adapter model-family detection and default constants' },
  { rule: 'R-4', path: 'packages/agent/llm/zai.js', reason: 'zai adapter default model constant' },
  // Eval, benchmark, script and training/seed data
  { rule: 'R-4', path: 'packages/ctm/bin/dev-seed-conversation.js', reason: 'dev-only synthetic transcript seeder: the model id is fixture data written into the seeded transcript, never a model that runs' },
  { rule: 'R-4', path: 'packages/ctm/bin/probe-refusal-scope.js', reason: 'dev-only refusal-scope re-measure probe: picks a cheap Claude model to exercise the installed client, not a working model (--model overrides)' },
  { rule: 'R-4', path: 'packages/agent/runtime/evaluation/cc-replay.js', reason: 'eval script' },
  { rule: 'R-4', path: 'packages/agent/runtime/fixtures/memda-subset/llm/providers.js', reason: 'reviewed synthetic fixture data; exact membership and bytes enforced by the public evaluation asset manifest' },
  { rule: 'R-4', path: 'packages/agent/runtime/evaluation/humaneval-adapter.js', reason: 'benchmark adapter' },
  { rule: 'R-4', path: 'packages/agent/runtime/evaluation/livecodebench-adapter.js', reason: 'benchmark adapter' },
  { rule: 'R-4', path: 'packages/agent/scripts/ab-visual-review.js', reason: 'one-off script' },
  { rule: 'R-5', path: 'packages/ctm/public/js/app/models-tab/parts/02.js', fn: '_portkeyDefaultBaseUrl', reason: 'gateway setup: default URL / header construction when creating a Portkey gateway, not row classification' },
  { rule: 'R-5', path: 'packages/ctm/public/js/app/models-providers/parts/01.js', fn: '_portkeyDialogAdvancedHtml', reason: 'gateway setup: default URL / header construction when creating a Portkey gateway, not row classification' },
  { rule: 'R-5', path: 'packages/ctm/public/js/app/models-providers/parts/02.js', fn: 'updateProviderPlaceholders', reason: 'gateway setup: default URL / header construction when creating a Portkey gateway, not row classification' },
  { rule: 'R-5', path: 'packages/ctm/public/js/app/models-providers/parts/02.js', fn: '_collectNewProviderPayload', reason: 'gateway setup: default URL / header construction when creating a Portkey gateway, not row classification' },
];

// ---------------------------------------------------------------------------------------
const ENV_KEYS = [
  'MEMDA_MODEL', 'MEMDA_PROVIDER', 'MEMDA_MODEL_FAST', 'MEMDA_MODEL_BALANCED',
  'MEMDA_MODEL_QUALITY', 'MEMDA_MODEL_COMPLEX', 'MEMDA_JOURNAL_NARRATIVE_MODEL',
];
const ENV_ALT = ENV_KEYS.join('|');
const R1_PROP_RE = new RegExp(`(?<![\\w$.])(?:process\\.env|env|serverConfig)\\??\\.(${ENV_ALT})\\b`, 'g');
const R1_BRACKET_RE = new RegExp(`(?<![\\w$.])(?:process\\.env|env|serverConfig)\\s*\\[\\s*(['"\`])(${ENV_ALT})\\1\\s*\\]`, 'g');
const R2_ASSIGN_RE = /\bprocess\.env\s*(?:\.\s*(MEMDA_MODEL|MEMDA_PROVIDER)\b|\[\s*(['"`])(MEMDA_MODEL|MEMDA_PROVIDER)\2\s*\])\s*=(?![=>])/g;
const R2_STRING_RE = /\bMEMDA_(?:MODEL|PROVIDER)=/g;
const R3_CALLEES = ['completeForRole', 'resolveRoleModel', 'callBackgroundLlm', 'callClaudeAsync'];
const R3_KEY_RE = /\b(task|taskType|feature)\s*:\s*(['"])([^'"\n]*)\2/g;
const R4_RE = /\b(claude-|gpt-|gemini-|deepseek-|kimi-|glm-|gemma)[a-z0-9.-]*\d/gi;
const R5_RE = /portkey\\?\.ai|x-portkey-/gi;
const R6_ALIAS_RE = /\b(?:sonnet|opus|haiku|fable|gpt-5\.6-terra)\b/gi;
const DELEGATE_TEMPLATES = [
  'packages/agent/skills/_templates/delegate-worker/templates/claude/SKILL.md',
  'packages/agent/skills/_templates/delegate-worker/templates/codex/SKILL.md',
];

const TEST_DIR_RE = /(^|\/)(tests|tests-integration|tests-e2e|tests-slow|tests-[\w-]+)(\/|$)/;
// Core trees, always scanned. No concrete directory is named in this linter: a plugin under
// plugins/<name>/ and any core tree alike declare their own scan roots (and model-name
// exemptions) in a lint-allowlists.json beside their files, discovered below.
const CORE_SCAN_ROOTS = ['packages/agent', 'packages/ctm'];

const PLUGIN_ALLOWLIST_FILE = 'lint-allowlists.json';
const PLUGIN_LINT_KEY = 'lint-model-roles';

// Every lint-allowlists.json under `root` — one per plugin directory, plus any found under a core
// scan tree — sorted for a stable report order. Core trees are walked with the same exclusions as
// the source scan (`isExcludedPath`), so a declaration in node_modules/tests/docs is ignored.
function pluginAllowlistFiles(root) {
  const files = [];
  const collect = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (isExcludedPath(`${rel}/`)) continue;
        collect(full);
      } else if (entry.isFile() && entry.name === PLUGIN_ALLOWLIST_FILE && !isExcludedPath(rel)) {
        files.push(full);
      }
    }
  };
  const dir = path.join(root, 'plugins');
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, PLUGIN_ALLOWLIST_FILE);
      if (fs.existsSync(file)) files.push(file);
    }
  }
  for (const scanRoot of CORE_SCAN_ROOTS) collect(path.join(root, scanRoot));
  return files.sort();
}

// Reads what the declaration files under `root` say for this linter and prefixes every path with
// the declaring file's directory so callers keep using repo-relative paths.
//   { scanRoots: string[], allow: entry[], malformed: [{ file, why }] }
function discoverPlugins(root) {
  const found = { scanRoots: [], allow: [], malformed: [] };
  for (const file of pluginAllowlistFiles(root)) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const prefix = `${path.posix.dirname(rel)}/`;
    const malformed = (why) => found.malformed.push({ file: rel, why });
    let config;
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      malformed(`is not valid JSON (${err.message})`);
      continue;
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      malformed('must hold an object keyed by linter name');
      continue;
    }
    const section = config[PLUGIN_LINT_KEY];
    if (section === undefined) continue;
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      malformed(`"${PLUGIN_LINT_KEY}" must be an object`);
      continue;
    }
    if (section.scanRoots !== undefined) {
      if (!Array.isArray(section.scanRoots) || section.scanRoots.some((r) => typeof r !== 'string' || !r)) {
        malformed('"scanRoots" must be an array of plugin-relative paths');
      } else {
        for (const scanRoot of section.scanRoots) found.scanRoots.push(prefix + scanRoot);
      }
    }
    if (section.allow !== undefined) {
      if (!Array.isArray(section.allow)) {
        malformed('"allow" must be an array');
      } else {
        for (const entry of section.allow) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.path !== 'string' || !entry.path) {
            malformed('"allow" entries must be objects with a plugin-relative "path"');
            continue;
          }
          found.allow.push({ ...entry, path: prefix + entry.path });
        }
      }
    }
  }
  return found;
}

function scanRoot() { return ROOT_OVERRIDE || REPO_ROOT; }

function isExcludedPath(rel) {
  if (TEST_DIR_RE.test(rel) || /\.test\.js$/.test(rel)) return true;
  if (/(^|\/)(node_modules|docs|\.worktrees|\.results|\.git|vendor|vendored)\//.test(rel)) return true;
  if (/\.min\.js$/.test(rel) || /\.bundle\.js$/.test(rel)) return true;
  return false;
}

function walk(root, dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (isExcludedPath(`${rel}/`)) continue;
      walk(root, full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js') && !isExcludedPath(rel)) {
      out.push(rel);
    }
  }
}

function collectFiles(root, pluginScanRoots = []) {
  const out = [];
  for (const r of [...CORE_SCAN_ROOTS, ...pluginScanRoots]) walk(root, path.join(root, r), out);
  return out.sort();
}

function lineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}
function lineNumber(starts, index) {
  let low = 0; let high = starts.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid] <= index) low = mid; else high = mid;
  }
  return low + 1;
}
function matching(source, open, oc, cc) {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === oc) depth += 1;
    else if (source[i] === cc) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}
function isBlankAt(masked, index, len) {
  // true when the span is non-code (string/template/regex/comment) in the fully-masked text.
  for (let i = index; i < index + len; i += 1) if (masked[i] !== ' ' && masked[i] !== '\n' && masked[i] !== '\r' && masked[i] !== '\t') return false;
  return true;
}

let _roles = null;
function loadRoles() {
  if (_roles) return _roles;
  const m = require('../packages/agent/llm/model-roles.js');
  _roles = new Set([...Object.keys(m.TASK_ROLE), ...m.ROLES]);
  return _roles;
}

// ---------------------------------------------------------------------------------------
// The string literal (quotes included) around `index`, or null when it is prose / not a bare id.
function literalSpan(stripped, masked, index) {
  let j = index - 1;
  while (j >= 0 && stripped[j] !== '\n' && !`'"\``.includes(stripped[j])) j -= 1;
  if (j < 0 || !`'"\``.includes(stripped[j])) return null;
  const q = stripped[j];
  let k = index;
  while (k < stripped.length && stripped[k] !== '\n' && stripped[k] !== q) k += 1;
  if (stripped[k] !== q) return null;
  const body = stripped.slice(j + 1, k);
  if (!/^[\w.:/@-]+$/.test(body)) return null;
  return { start: j, end: k };
}

// (i) `|| 'id'` / `?? 'id'`; (ii) `...model: 'id'`; (iii) `const ...MODEL... = 'id'`;
// (iv) second argument of a call to a function whose name has Model/Provider.
function decisionShape(stripped, lit) {
  const before = stripped.slice(Math.max(0, lit.start - 200), lit.start);
  if (/(\|\||\?\?)\s*$/.test(before)) return 'default via || / ??';
  const key = /(?:^|[\s,{(])['"]?([A-Za-z_$][\w$]*)['"]?\s*:\s*$/.exec(before);
  if (key && /model$/i.test(key[1])) return `property ${key[1]}:`;
  const decl = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
  if (decl && /MODEL/i.test(decl[1])) return `declaration ${decl[1]}`;
  const call = /([A-Za-z_$][\w$]*)\s*\(\s*[^(),]*,\s*$/.exec(before);
  if (call && /(Model|Provider)/.test(call[1])) return `argument 2 of ${call[1]}()`;
  return null;
}

function scanFile(root, rel, validTasks) {
  const source = readLintSource(path.join(root, rel));
  const masked = maskNonCode(source);
  const stripped = stripComments(source);
  const starts = lineStarts(source);
  const lines = source.split('\n');
  const ranges = findFunctionRanges(masked);
  const found = [];
  const add = (rule, index, extra = {}) => {
    const line = lineNumber(starts, index);
    found.push({
      file: rel,
      line,
      rule,
      fn: enclosingFunctionName(ranges, index),
      excerpt: (lines[line - 1] || '').trim().slice(0, 140),
      ...extra,
    });
  };

  // Property / bracket reads (assignment LHS is R-2's).
  let m;
  R1_PROP_RE.lastIndex = 0;
  while ((m = R1_PROP_RE.exec(masked))) {
    let c = m.index + m[0].length;
    while (/[ \t]/.test(masked[c] || '')) c += 1;
    if (masked[c] === '=' && masked[c + 1] !== '=' && masked[c + 1] !== '>') continue;
    add('R-1', m.index);
  }
  R1_BRACKET_RE.lastIndex = 0;
  while ((m = R1_BRACKET_RE.exec(stripped))) {
    if (isBlankAt(masked, m.index, 3)) continue; // inside a string/comment
    add('R-1', m.index);
  }
  // Destructure `{ X } = process.env|env|serverConfig`.
  const destructRe = /\{/g;
  while ((m = destructRe.exec(masked))) {
    const close = matching(masked, m.index, '{', '}');
    if (close < 0) continue;
    let c = close + 1;
    while (/\s/.test(masked[c] || '')) c += 1;
    if (masked[c] !== '=' || masked[c + 1] === '=') continue;
    const rhs = masked.slice(c + 1, c + 60).trimStart();
    if (!/^(?:process\.env|env|serverConfig)\b(?!\.)/.test(rhs) && !/^(?:process\.env|env|serverConfig)\s*[;,)\n]/.test(rhs)) continue;
    // identifiers inside the braces are masked-safe (keys are code); look at stripped for the same span.
    const block = stripped.slice(m.index + 1, close);
    const keyRe = new RegExp(`\\b(${ENV_ALT})\\b`, 'g');
    let k;
    while ((k = keyRe.exec(block))) add('R-1', m.index + 1 + k.index);
  }

  // Assignment + string literal writes.
  R2_ASSIGN_RE.lastIndex = 0;
  while ((m = R2_ASSIGN_RE.exec(masked))) add('R-2', m.index);
  R2_ASSIGN_RE.lastIndex = 0;
  const strAssign = /\bprocess\.env\s*\[\s*(['"`])(MEMDA_MODEL|MEMDA_PROVIDER)\1\s*\]\s*=(?![=>])/g;
  while ((m = strAssign.exec(stripped))) if (!isBlankAt(masked, m.index, 3)) add('R-2', m.index);
  R2_STRING_RE.lastIndex = 0;
  while ((m = R2_STRING_RE.exec(stripped))) {
    if (isBlankAt(masked, m.index, m[0].length)) add('R-2', m.index);
  }

  // Literal task/taskType/feature in the options of the role-routed callers.
  for (const callee of R3_CALLEES) {
    const callRe = new RegExp(`\\b${callee}\\s*\\(`, 'g');
    while ((m = callRe.exec(masked))) {
      const open = m.index + m[0].length - 1;
      const close = matching(masked, open, '(', ')');
      if (close < 0) continue;
      const argText = stripped.slice(open, close + 1);
      const kre = new RegExp(R3_KEY_RE.source, 'g');
      let k;
      while ((k = kre.exec(argText))) {
        if (isBlankAt(masked, open + k.index, 1)) continue; // key text must be code
        if (validTasks.has(k[3])) continue;
        add('R-3', open + k.index, { detail: `${callee}(${k[1]}: '${k[3]}')` });
      }
    }
  }

  // A model-id string literal in a DECISION shape (a hard-coded model default).
  R4_RE.lastIndex = 0;
  while ((m = R4_RE.exec(stripped))) {
    if (!isBlankAt(masked, m.index, m[0].length)) continue;
    const lit = literalSpan(stripped, masked, m.index);
    if (!lit) continue;
    const shape = decisionShape(stripped, lit);
    if (shape) add('R-4', lit.start, { detail: shape });
  }

  // Portkey base-url / header tests in the browser code.
  if (/^packages\/ctm\/public\//.test(rel)) {
    R5_RE.lastIndex = 0;
    while ((m = R5_RE.exec(stripped))) add('R-5', m.index);
  }
  return found;
}

// The delegate skill templates are markdown, so scan the raw text line by line.
function scanDelegateTemplates(root) {
  const found = [];
  for (const rel of DELEGATE_TEMPLATES) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const lines = readLintSource(full).split('\n');
    lines.forEach((text, i) => {
      for (const re of [new RegExp(R4_RE.source, 'gi'), new RegExp(R6_ALIAS_RE.source, 'gi')]) {
        const m = re.exec(text);
        if (m) {
          found.push({ file: rel, line: i + 1, rule: 'R-6', fn: null, detail: `model literal "${m[0]}"`, excerpt: text.trim().slice(Math.max(0, m.index - 40), m.index + 100) });
          return; // one finding per line
        }
      }
    });
  }
  return found;
}

// `mergePluginEntries` is false only for an override allow-list (LINT_MODEL_ROLES_ALLOWLIST),
// which replaces the list entirely; declared scan roots are discovered in both cases.
function scanTree(root, allowList, validTasks = loadRoles(), { mergePluginEntries = true } = {}) {
  const plugins = discoverPlugins(root);
  const files = collectFiles(root, plugins.scanRoots);
  const effective = mergePluginEntries ? [...allowList, ...plugins.allow] : [...allowList];
  const raw = [];
  for (const rel of files) raw.push(...scanFile(root, rel, validTasks));
  raw.push(...scanDelegateTemplates(root));

  const findings = [];
  for (const bad of plugins.malformed) {
    findings.push({
      file: bad.file, line: 0, rule: '?', excerpt: `plugin lint allowlist ${bad.why}`, stale: true,
    });
  }
  const seen = new Set();
  const used = new Array(effective.length).fill(0);
  for (const f of raw) {
    const key = `${f.rule}|${f.file}|${f.line}`;
    if (seen.has(key)) continue; // one finding per rule per line
    seen.add(key);
    let allowed = false;
    effective.forEach((e, i) => {
      if (e.rule !== f.rule || e.path !== f.file) return;
      if (e.fn && e.fn !== (f.fn || '(module-level)') && e.fn !== '*') return;
      used[i] += 1;
      allowed = true;
    });
    if (!allowed) findings.push(f);
  }
  effective.forEach((e, i) => {
    const full = path.join(root, e.path || '');
    const stale = (why) => findings.push({
      file: e.path || '(no path)', line: 0, rule: e.rule || '?', excerpt: `STALE allow-list entry ${JSON.stringify({ rule: e.rule, path: e.path, fn: e.fn })}: ${why}`, stale: true,
    });
    if (!e.rule || !e.path || !e.reason) return stale('entry needs rule, path and reason');
    if (!e.fn && e.rule !== 'R-4') return stale('fn is required except for path-level R-4 entries');
    if (!fs.existsSync(full)) return stale('path no longer exists');
    if (e.fn && e.fn !== '*' && e.fn !== '(module-level)' && !readLintSource(full).includes(e.fn)) return stale('fn no longer occurs in that file');
    if (used[i] === 0) return stale('matched zero findings in this run');
  });
  findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
  return { findings, raw, files, allowList: effective };
}

function loadAllowList() {
  if (!ROOT_OVERRIDE) return ALLOW_LIST;
  const p = process.env.LINT_MODEL_ROLES_ALLOWLIST;
  return p ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
}

function format(f) {
  return f.stale ? `${f.file}:${f.line} ${f.rule} ${f.excerpt}` : `${f.file}:${f.line} ${f.rule} ${f.detail ? `${f.detail} | ` : ''}${f.excerpt}`;
}

function run() {
  const reportOnly = process.argv.slice(2).includes('--report');
  const { findings, files, allowList } = scanTree(
    scanRoot(), loadAllowList(), loadRoles(), { mergePluginEntries: !ROOT_OVERRIDE },
  );
  if (reportOnly) {
    console.log(`[lint-model-roles] ${files.length} files scanned`);
    console.log('[lint-model-roles] allow-list:');
    for (const e of allowList) console.log(`    ${e.rule} ${e.path}${e.fn ? ` #${e.fn}` : ''} -- ${e.reason}`);
    console.log(`[lint-model-roles] ${findings.length} finding(s)`);
    for (const f of findings) console.log(`  ${format(f)}`);
    return 0;
  }
  for (const f of findings) console.error(format(f));
  return findings.length ? 1 : 0;
}

if (require.main === module) process.exit(run());

module.exports = { run, scanTree, scanFile, scanDelegateTemplates, collectFiles, discoverPlugins, CORE_SCAN_ROOTS, ALLOW_LIST, ENV_KEYS, DELEGATE_TEMPLATES };
