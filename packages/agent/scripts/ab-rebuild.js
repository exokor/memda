#!/usr/bin/env node
'use strict';

// A/B rebuild harness for the design-taste series.
//
// Replays an owner-supplied rebuild brief through the patched Memda
// coding orchestrator (plan + execute, with the design discipline,
// browser_screenshot tool, and visual review pass). The brief, default
// output dir, and photo source live in a gitignored config file outside
// the repo so private subject material never enters git history.
//
// CONFIG (gitignored): ~/.memda/data/ab-rebuild-config.json
//   {
//     "label_default": "...",
//     "out_dir_default": "...",
//     "photos_src": "...",
//     "rebuild_prompt": "..."   // ${OUT_DIR} / ${PHOTOS_SRC} interpolated
//   }
// Override path via --config=<path> or env MEMDA_AB_CONFIG.
//
// USAGE:
//   node packages/agent/scripts/ab-rebuild.js \
//     [--out=...] [--photos=...] [--config=<json>] \
//     [--provider=deepseek] [--model=deepseek-v4-pro] \
//     [--timeout-ms=1800000] [--max-subtasks=6] [--dry-run]
//
// Pass --provider=claude-cli to route through the claude.ai
// subscription (no API key needed); --provider=anthropic with
// --anthropic-portkey-from-brain to use the user's Portkey-Claude
// gateway from the brain DB.
//
// Brain DB is isolated under a temp dir so the run does not collide
// with the primary Memda instance.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [a, true];
  }),
);

const CONFIG_PATH = args.config
  || process.env.MEMDA_AB_CONFIG
  || path.join(os.homedir(), '.memda', 'data', 'ab-rebuild-config.json');
let CONFIG;
try {
  CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (e) {
  console.error(`ERROR: cannot read A/B config at ${CONFIG_PATH}: ${e.message}`);
  console.error('Create one with shape: { label_default, out_dir_default, photos_src, rebuild_prompt }');
  console.error('Or pass --config=<path>.');
  process.exit(1);
}
const requiredKeys = ['out_dir_default', 'photos_src', 'rebuild_prompt'];
for (const k of requiredKeys) {
  if (!CONFIG[k]) {
    console.error(`ERROR: config at ${CONFIG_PATH} is missing required key: ${k}`);
    process.exit(1);
  }
}

const OUT_DIR = args.out || CONFIG.out_dir_default;
const PHOTOS_SRC = args.photos || CONFIG.photos_src;
const TIMEOUT_MS = Number(args['timeout-ms']) || 30 * 60 * 1000;
const MAX_SUBTASKS = Number(args['max-subtasks']) || 6;
const SUBTASK_BUDGET_USD = Number(args['budget-per-subtask']) || 5.0;
const TOTAL_BUDGET_USD = Number(args['budget-total']) || 30.0;
const PROVIDER = args.provider || 'deepseek';
const MODEL = args.model || (PROVIDER === 'deepseek' ? 'deepseek-v4-pro' : 'claude-sonnet-4-6');
const DRY_RUN = Boolean(args['dry-run']);
// When set with --provider=anthropic, read Memda's preferred Portkey config
// from the user's brain DB (~/.memda/data) and inject it into the anthropic
// client. Keeps the rebuild's own brain isolated; only the credential bundle
// is borrowed. Required env to access the user brain: MEMDA_DATA_DIR is set
// to the user's real brain path BEFORE the script's mkdtempSync override.
const USE_PORTKEY_FROM_BRAIN = Boolean(args['anthropic-portkey-from-brain']);
// Resolve user brain dir BEFORE we override MEMDA_DATA_DIR for our isolated brain.
const USER_BRAIN_DIR = args['user-brain-dir']
  || process.env.MEMDA_USER_BRAIN_DIR
  || process.env.MEMDA_DATA_DIR
  || `${os.homedir()}/.memda/live-data`;
let _portkeyConfigCache = null;
if (USE_PORTKEY_FROM_BRAIN) {
  const prevDir = process.env.MEMDA_DATA_DIR;
  const prevRole = process.env.CTM_PROCESS_ROLE;
  process.env.MEMDA_DATA_DIR = USER_BRAIN_DIR;
  process.env.CTM_PROCESS_ROLE = '';
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const brain = require('../brain');
  brain.ensureDb();
  const preferred = brain.getPreferredModelProviderForType('anthropic');
  if (!preferred) {
    console.error('ERROR: no preferred anthropic provider in user brain at', USER_BRAIN_DIR);
    process.exit(1);
  }
  const full = brain.getModelProviderWithKey(preferred.id);
  // The runtime is the single writer of `x-portkey-api-key` — a Portkey
  // route row stores bare headers, so read them through the shared helper
  // (llm/portkey.js) instead of the raw column.
  const { portkeyRequestHeaders } = require('../llm/portkey');
  _portkeyConfigCache = {
    providerId: full.id,
    baseUrl: full.base_url,
    customHeaders: portkeyRequestHeaders(full),
    apiKey: full.api_key_encrypted || full.api_key || 'portkey-placeholder',
  };
  brain.closeDb?.();
  if (prevDir) process.env.MEMDA_DATA_DIR = prevDir; else delete process.env.MEMDA_DATA_DIR;
  if (prevRole) process.env.CTM_PROCESS_ROLE = prevRole; else delete process.env.CTM_PROCESS_ROLE;
}

// claude-cli is the subscription-billed shell-out path; everything else
// uses the API-key-backed direct provider (deepseek, anthropic, etc.).
const USE_CLI = PROVIDER === 'claude-cli';
if (USE_CLI && !process.env.MEMDA_CODING_USE_CLI) {
  process.env.MEMDA_CODING_USE_CLI = 'true';
} else if (!USE_CLI) {
  delete process.env.MEMDA_CODING_USE_CLI;
}

// Isolated brain BEFORE requiring the orchestrator. We ALWAYS override
// MEMDA_DATA_DIR (even if pre-set) so the rebuild cannot collide with
// the user's primary brain DB.
process.env.MEMDA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ab-data-'));

// The prompt template lives in the gitignored config so subject-specific
// material never enters the repo. ${OUT_DIR} and ${PHOTOS_SRC} are
// interpolated; all other text is treated as literal.
const REBUILD_PROMPT = String(CONFIG.rebuild_prompt)
  .replace(/\$\{OUT_DIR\}/g, OUT_DIR)
  .replace(/\$\{PHOTOS_SRC\}/g, PHOTOS_SRC);

const LABEL = args.label || CONFIG.label_default || 'ab-rebuild';
console.log(`═══ Memda A/B rebuild — ${LABEL} ═══`);
console.log('Output directory   :', OUT_DIR);
console.log('Photo source       :', PHOTOS_SRC);
console.log('Timeout (ms)       :', TIMEOUT_MS);
console.log('Max subtasks       :', MAX_SUBTASKS);
console.log('Budget per subtask :', `$${SUBTASK_BUDGET_USD}`);
console.log('Budget total       :', `$${TOTAL_BUDGET_USD}`);
console.log('Provider           :', PROVIDER);
console.log('Model              :', MODEL);
console.log('Brain dir          :', process.env.MEMDA_DATA_DIR);
if (USE_CLI) {
  console.log('Auth               : claude.ai subscription (claude-cli)');
} else if (PROVIDER === 'deepseek') {
  console.log('Auth               :', process.env.DEEPSEEK_API_KEY ? 'DEEPSEEK_API_KEY (set)' : 'DEEPSEEK_API_KEY (MISSING)');
} else if (PROVIDER === 'anthropic' && _portkeyConfigCache) {
  console.log('Auth               : portkey via user brain');
  console.log('Portkey provider   :', _portkeyConfigCache.providerId);
  console.log('Portkey baseUrl    :', _portkeyConfigCache.baseUrl);
  console.log('Portkey headers    :', Object.keys(_portkeyConfigCache.customHeaders).join(', '));
}
console.log('Dry run            :', DRY_RUN);
console.log();
console.log('Prompt:');
console.log('───');
console.log(REBUILD_PROMPT);
console.log('───');
console.log();

if (!fs.existsSync(PHOTOS_SRC)) {
  console.error(`ERROR: source photo dir not found: ${PHOTOS_SRC}`);
  process.exit(1);
}

if (DRY_RUN) {
  console.log('[dry-run] not invoking agent. Re-run without --dry-run to execute.');
  process.exit(0);
}

if (fs.existsSync(OUT_DIR)) {
  console.error(`ERROR: output directory already exists: ${OUT_DIR}`);
  console.error('Move or delete it first to keep the A/B comparison clean.');
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, 'site'), { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, 'site', 'images'), { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, 'docs'), { recursive: true });

try {
  execFileSync('git', ['init', '-q'], { cwd: OUT_DIR, stdio: 'inherit' });
  fs.writeFileSync(path.join(OUT_DIR, '.gitignore'), 'node_modules/\n*.log\n');
  execFileSync('git', ['add', '.gitignore'], { cwd: OUT_DIR });
  execFileSync(
    'git',
    ['-c', 'user.email=memda@local', '-c', 'user.name=memda', 'commit', '-q', '-m', 'init'],
    { cwd: OUT_DIR },
  );
} catch (e) {
  console.warn('[warn] git init failed:', e.message);
}

const orchestrator = require('../coding-orchestrator');

async function main() {
  const t0 = Date.now();

  const lastEvent = { msg: '' };
  const onProgress = (evt) => {
    const t = ((Date.now() - t0) / 1000).toFixed(1);
    const phase = evt.phase || evt.type || 'progress';
    const step = evt.step !== undefined ? ` step=${evt.step}` : '';
    const retry = evt.retry !== undefined ? ` retry=${evt.retry}` : '';
    const msg = evt.message ? ` ${evt.message}` : (evt.error ? ` err=${String(evt.error).slice(0, 80)}` : '');
    const line = `[+${t}s] ${phase}${step}${retry}${msg}`;
    if (line !== lastEvent.msg) {
      console.log(line);
      lastEvent.msg = line;
    }
  };

  // Skip the brain/MCP context — the orchestrator's default queries
  // search_memories which dumps multi-KB past-session blobs and explodes
  // the planning prompt past most models' context limits. The
  // frontend-design discipline is already inlined in the system prompt
  // (PR 1) so we don't lose anything by skipping the MCP skill resolver.
  const leanCapabilities = { mcpClient: null, skillRunner: null };

  // Build provider instance. The orchestrator expects a fully-
  // instantiated client with .chat(), not a config object. CLI mode
  // resolves a different way (shell-out, no instance needed).
  let providerInstance = null;
  if (!USE_CLI) {
    const { createClient } = require('../llm/client');
    if (PROVIDER === 'deepseek') {
      providerInstance = createClient('deepseek', {
        apiKey: process.env.DEEPSEEK_API_KEY,
        thinking: 'enabled',
      });
    } else if (PROVIDER === 'anthropic' && _portkeyConfigCache) {
      providerInstance = createClient('anthropic', {
        apiKey: _portkeyConfigCache.apiKey,
        baseUrl: _portkeyConfigCache.baseUrl,
        customHeaders: _portkeyConfigCache.customHeaders,
      });
    } else {
      providerInstance = createClient(PROVIDER, {});
    }
  }

  console.log(`[${new Date().toISOString()}] planning...`);
  const planOpts = {
    max_subtasks: MAX_SUBTASKS,
    onProgress,
    subtask_timeout_ms: TIMEOUT_MS,
    subtask_budget_usd: SUBTASK_BUDGET_USD,
    total_budget_usd: TOTAL_BUDGET_USD,
    model: MODEL,
    capabilities: leanCapabilities,
    // Generous turn budget for build subtasks — see DEFAULT_MAX_TURNS_BY_MODE.
    subtask_max_turns: 200,
  };
  if (USE_CLI) {
    // The script runs subagents in an isolated fresh git repo with no
    // existing user data, so autonomous Write/Bash is safe here.
    planOpts.permissionMode = 'bypassPermissions';
  } else {
    // Direct API providers still go through Memda's permission service.
    // This A/B harness runs in a fresh isolated repo, so avoid waiting for
    // interactive permission prompts that no one will answer during CI/manual
    // benchmark runs.
    planOpts.headless = true;
    planOpts.headlessPolicy = 'allow';
    planOpts.permissionTimeoutMs = 0;
  }
  if (providerInstance) planOpts.provider = providerInstance;
  const planData = await orchestrator.plan(REBUILD_PROMPT, OUT_DIR, planOpts);
  console.log();
  console.log(`Plan generated — ${planData.plan.subtasks.length} subtask(s):`);
  for (const [i, s] of planData.plan.subtasks.entries()) {
    console.log(`  ${i + 1}. ${s.title}`);
  }
  console.log();

  console.log(`[${new Date().toISOString()}] executing...`);
  const report = await orchestrator.execute(planData, { cwd: OUT_DIR, onProgress });

  const t1 = Date.now();
  console.log();
  console.log(`═══ Done in ${((t1 - t0) / 1000).toFixed(1)}s ═══`);
  console.log('Success         :', report.success);
  console.log('Branch          :', report.branch);
  console.log('Commit          :', report.commit);
  console.log('Summary         :', report.summary);
  if (report.concerns?.length) {
    console.log('Concerns:');
    for (const c of report.concerns) console.log('  -', c);
  }
  if (report.visualReview) {
    console.log('Visual review   :', JSON.stringify(report.visualReview, null, 2));
  }
  if (report.error) {
    console.log('Error           :', report.error);
  }
  if (!report.success) process.exit(2);

  console.log();
  console.log('Output: file://' + path.join(OUT_DIR, 'site', 'index.html'));
  console.log('Next  : node packages/agent/scripts/ab-visual-review.js \\');
  console.log('          --url=file://' + path.join(OUT_DIR, 'site', 'index.html') + ' \\');
  console.log('          --label=' + LABEL);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(3);
});
