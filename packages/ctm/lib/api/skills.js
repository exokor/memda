'use strict';

// Coding-CLI skill installer routes. Brand-new routes registered directly through
// lib/api-router.js's registerApiRoutes() -- never added to the legacy
// handleApi if/else chain (tests-integration/api-router-parity.test.js's
// dual-dispatch check would fail if they were).
//
// GET  /api/skills/install-cli/status         -> { ok, name, bundledVersion, agents: { claude: plan, codex: plan } }
// POST /api/skills/install-cli?agent=&name=[&overwrite=edited] -> apply result
// GET  /api/skills/ctm-plugin/status          -> { ok, enabled, version, skills, agents: { claude, codex } }
//
// Contract:
//   200 { ok:true, result, plan }                       create | removed | update | noop | edited+overwrite
//   409 { ok:false, error:'user_authored', plan }       conflict
//   409 { ok:false, error:'edited', plan }              edited without overwrite=edited
//   409 { ok:false, error:'newer_installed', plan }     newer
//   409 { ok:false, error:'ctm_plugin_lane' }           a claude/codex name the CTM plugin ships, lane on
//   403 { ok:false, error:'real_home_write_blocked', plan }   a non-primary instance, real home
//   400 { ok:false, error }                             unknown agent/skill or a bad overwrite value
//   500 { ok:false, error }                             I/O failure
//   409 { ok:false, error:'plan_changed', plan }        (not in the doc table) lost a race with another writer; retry
//
// Same auth posture as /api/otel/install (lib/api/misc-ops.js): no
// additional token check in the handler body -- both routes run in the
// default 'api' dispatch phase, which server.js only reaches after its
// outer request pipeline's localhost/Cloudflare-Access authorization gate.
//
// name is restricted to the skills coding-cli-skill-installer.js manages
// ('delegate') -- see MANAGED_SKILLS there. An unknown name/agent is a 400,
// not a 500: this is a small, deliberately closed surface, not a generic
// file-write endpoint.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerApiRoutes } = require('../api-router');
const installer = require('../coding-cli-skill-installer');
const ctmPlugin = require('../ctm-plugin');

const SUPPORTED_AGENTS = installer.MANAGED_AGENTS;
const SUPPORTED_SKILLS = Object.keys(installer.MANAGED_SKILLS);

// The "CTM skills" discovery
// card's status route. Read-only: it reports the plugin lane, the tree, the last Codex sync outcome
// and every copy of a CTM skill name that would WIN THE BARE NAME over the plugin (/name stays the
// user's or an older copy's; CTM's answer moves to /ctm:name). It never installs, retires or writes.
//
// Each agent also carries
// `invocation` -- { <skill name>: '/ctm:<name>' | '$ctm:<name>' } -- and `failure`, the lane
// outcome's failure object ({agent, args, code, stdout, stderr}) or null.
const CODEX_PLUGIN_LANE_ACTIONS = Object.freeze(new Set(['noop', 'installed', 'updated']));
/** The `.agents` skill root Codex also reads (`~/.agents/skills`). */
const AGENTS_SKILLS_DIRNAME = '.agents';
// The two harnesses
// CTM ships a plugin for, and the invocation prefix each host namespaces a plugin skill with.
const CTM_PLUGIN_AGENTS = Object.freeze(new Set(['claude', 'codex']));
const PLUGIN_INVOCATION_PREFIX = Object.freeze({ claude: '/ctm:', codex: '$ctm:' });

// Injected by register({ isPrimary }) (server.js passes isPrimaryInstance({ configDir })), so a
// dev/test instance can never write the real home. Module scope: the handlers are only
// reachable through the router.
let _isPrimary = () => false;
// Test seam: the real home the gate compares against (default: the password-database home).
let _realHome = null;

function installerOptions(extra) {
  const opts = { isPrimary: Boolean(_isPrimary()) };
  if (_realHome) opts.realHome = _realHome;
  return extra ? { ...opts, ...extra } : opts;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Named fields only (never the raw plan, which carries file hashes and the parsed marker). The
 *  install target IS a path, so paths under the user's own home are expected UI content. */
function publicPlan(plan) {
  const marker = plan.marker || {};
  return {
    agent: plan.agent,
    name: plan.name,
    targetDir: plan.targetDir,
    targetFile: plan.targetFile,
    action: plan.action,
    installedVersion: plan.installedVersion,
    bundledVersion: plan.bundledVersion,
    updatedAt: marker.updatedAt || null,
    updatedBy: marker.updatedBy || null,
    previousVersion: marker.previousVersion || null,
    writeAllowed: plan.writeAllowed,
  };
}

async function apiSkillsInstallCliStatus(req, res, url) {
  const name = url.searchParams.get('name') || 'delegate';
  if (!SUPPORTED_SKILLS.includes(name)) {
    return sendJson(res, 400, { ok: false, error: `Unknown skill: ${name}` });
  }
  try {
    const bundledVersion = await installer._internals.readBundledVersion(name);
    const agents = {};
    for (const agent of SUPPORTED_AGENTS) {
      try {
        agents[agent] = publicPlan(await installer.planSkillInstall(agent, name, installerOptions()));
      } catch (e) {
        agents[agent] = { agent, name, error: e.message };
      }
    }
    return sendJson(res, 200, { ok: true, name, bundledVersion, agents });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

async function apiSkillsInstallCliPost(req, res, url) {
  const agent = url.searchParams.get('agent');
  const name = url.searchParams.get('name') || 'delegate';
  const overwrite = url.searchParams.get('overwrite') || null;
  if (!SUPPORTED_AGENTS.includes(agent)) {
    return sendJson(res, 400, { ok: false, error: `Unknown agent: ${agent}` });
  }
  if (!SUPPORTED_SKILLS.includes(name)) {
    return sendJson(res, 400, { ok: false, error: `Unknown skill: ${name}` });
  }
  if (overwrite !== null && overwrite !== 'edited') {
    return sendJson(res, 400, { ok: false, error: `Unknown overwrite value: ${overwrite}` });
  }
  // While the plugin lane is on, a
  // claude/codex name the CTM plugin ships has exactly one writer -- the plugin tree. A copy under a
  // harness skill root is what makes a stale `/name` win over `/ctm:name`, so this route refuses
  // to create one. `dsh` keeps its copy lane: CTM ships no plugin for it.
  if (CTM_PLUGIN_AGENTS.has(agent) && Object.hasOwn(installer.MANAGED_SKILLS, name) && ctmPlugin.ctmPluginEnabled()) {
    return sendJson(res, 409, { ok: false, error: 'ctm_plugin_lane' });
  }
  try {
    const opts = installerOptions();
    const plan = await installer.planSkillInstall(agent, name, opts);
    const pub = publicPlan(plan);
    if (!plan.writeAllowed) return sendJson(res, 403, { ok: false, error: 'real_home_write_blocked', plan: pub });
    if (plan.action === 'conflict') return sendJson(res, 409, { ok: false, error: 'user_authored', plan: pub });
    if (plan.action === 'newer') return sendJson(res, 409, { ok: false, error: 'newer_installed', plan: pub });
    if (plan.action === 'edited' && overwrite !== 'edited') return sendJson(res, 409, { ok: false, error: 'edited', plan: pub });
    const result = await installer.applySkillInstall(plan, { ...opts, mode: 'user', overwrite });
    if (result.skipped === 'write_blocked_real_home') return sendJson(res, 403, { ok: false, error: 'real_home_write_blocked', plan: pub });
    if (result.skipped) return sendJson(res, 409, { ok: false, error: result.skipped, plan: pub });
    return sendJson(res, 200, { ok: true, result, plan: pub });
  } catch (e) {
    // An I/O failure is a server error, not a bad request (was a 400).
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

/** HANDLE: ENOENT / ENOTDIR is the ordinary "no copy here" answer; any other stat failure is real. */
async function exists(target) {
  try {
    await fsp.stat(target);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

/** One shadow `source` from the installer's classification of a copy at a known directory:
 *  no marker -> the user's own skill; marker + bytes CTM never wrote -> an edited older copy;
 *  marker + pristine bytes (noop|update|newer) -> an older CTM copy. `create`/`removed` cannot
 *  happen for a directory whose SKILL.md we just stat'd, but fall back to the CTM-copy label
 *  rather than inventing a fourth source. */
function shadowSourceFor(action) {
  if (action === 'conflict') return 'user';
  if (action === 'edited') return 'legacy-edited';
  return 'legacy';
}

/** The skill roots that can hold a copy of a CTM skill name, each paired with the installer options
 *  whose resolved root is EXACTLY that directory (so planSkillInstall's classification — marker,
 *  known-sha set — is computed against the copy we found, not against the harness default root).
 *  claude: <CLAUDE_CONFIG_DIR|~/.claude>/skills. codex: $CODEX_HOME/skills and ~/.agents/skills. */
function shadowRootsFor(agent, homeDir) {
  if (agent === 'claude') {
    return [{ root: installer.skillsRootFor('claude', { homeDir }), opts: installerOptions() }];
  }
  const agentsHome = path.join(homeDir, AGENTS_SKILLS_DIRNAME);
  return [
    { root: installer.skillsRootFor('codex', { homeDir }), opts: installerOptions() },
    // Pointing CODEX_HOME at ~/.agents makes skillsRootFor('codex') resolve to ~/.agents/skills.
    { root: path.join(agentsHome, 'skills'), opts: installerOptions({ env: { ...process.env, CODEX_HOME: agentsHome } }) },
  ];
}

/** Every <root>/<name>/SKILL.md that exists, classified. Read-only: planSkillInstall does no I/O write. */
async function collectShadows(agent, names, roots) {
  const shadows = [];
  for (const { root, opts } of roots) {
    for (const name of names) {
      const dir = path.join(root, name);
      if (!(await exists(path.join(dir, 'SKILL.md')))) continue;
      const plan = await installer.planSkillInstall(agent, name, opts);
      shadows.push({ name, source: shadowSourceFor(plan.action), path: dir });
    }
  }
  return shadows;
}

/** One agent's canonical invocations, `<skill name> -> '/ctm:<name>' | '$ctm:<name>'`. The
 *  namespaced form is what the host resolves the plugin's skill to, so it is the name the card shows
 *  whether or not a shadow holds the bare one. */
function pluginInvocationsFor(agent, skills) {
  const prefix = PLUGIN_INVOCATION_PREFIX[agent] || '';
  const out = {};
  for (const name of skills) out[name] = `${prefix}${name}`;
  return out;
}

/** The lane outcome's failure, or null. Each sync outcome carries a `failure` object
 *  `{args, code, stdout, stderr}`; an older outcome (or none at all) carries none. */
function pluginFailureOf(outcome) {
  return (outcome && outcome.failure) || null;
}

async function apiSkillsCtmPluginStatus(req, res, url) {
  try {
    const status = ctmPlugin.getCtmPluginStatus() || {};
    const tree = status.tree || null;
    const codex = status.codex || null;
    const claudeUser = status.claudeUser || null;
    const enabled = ctmPlugin.ctmPluginEnabled();
    const skills = tree && Array.isArray(tree.skills) && tree.skills.length
      ? tree.skills.slice()
      : Object.keys(installer.MANAGED_SKILLS).sort();
    const homeDir = os.homedir();
    return sendJson(res, 200, {
      ok: true,
      enabled,
      version: tree && tree.version ? String(tree.version) : null,
      skills,
      agents: {
        claude: {
          lane: enabled && tree ? 'plugin-dir' : 'legacy',
          invocation: pluginInvocationsFor('claude', skills),
          failure: pluginFailureOf(claudeUser),
          shadows: await collectShadows('claude', skills, shadowRootsFor('claude', homeDir)),
        },
        codex: {
          lane: enabled && codex && CODEX_PLUGIN_LANE_ACTIONS.has(codex.action) ? 'plugin' : 'legacy',
          installedVersion: codex && codex.installedVersion ? String(codex.installedVersion) : null,
          sync: codex ? { action: codex.action || null, reason: codex.reason || null } : null,
          invocation: pluginInvocationsFor('codex', skills),
          failure: pluginFailureOf(codex),
          shadows: await collectShadows('codex', skills, shadowRootsFor('codex', homeDir)),
        },
      },
    });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

function register({ isPrimary = () => false } = {}) {
  _isPrimary = isPrimary;
  registerApiRoutes('skills', [
    { method: 'GET', path: '/api/skills/install-cli/status', handler: (req, res, url) => apiSkillsInstallCliStatus(req, res, url) },
    { method: 'POST', path: '/api/skills/install-cli', handler: (req, res, url) => apiSkillsInstallCliPost(req, res, url) },
    { method: 'GET', path: '/api/skills/ctm-plugin/status', handler: (req, res, url) => apiSkillsCtmPluginStatus(req, res, url) },
  ]);
}

module.exports = {
  register,
  // Exported for direct unit-testing without going through the router.
  apiSkillsInstallCliStatus,
  apiSkillsInstallCliPost,
  apiSkillsCtmPluginStatus,
  _setRealHomeForTests(dir) { _realHome = dir || null; },
};
