// One-shot boot refresh of the managed coding-CLI skill copies.
//
// At startup CTM applies `update` (boot mode) to every managed skill copy whose text is untouched and
// differs from the bundle. It never creates, and never touches an edited / user-authored / newer /
// removed copy: lib/coding-cli-skill-installer.js owns that classification and the per-root write
// gate (a non-primary instance cannot write the real home; a dev instance whose CODEX_HOME is in
// /tmp may still update its own copy), so this module deliberately does NOT gate on isPrimary.
//
// Modelled on lib/agent-hooks-boot-prune.js: _resumeShadowAfterBoot() (server.js) is re-entrant, so a
// module-level promise latch makes the sync run at most once per process -- every later call returns
// the SAME in-flight/settled promise. Never throws, never blocks boot: every failure goes to the
// caller's error sink (`report`) and is swallowed here. Every outcome is logged.
//
// The SAME latch also materialises the
// content-addressed CTM plugin tree (lib/ctm-plugin.js) and sweeps old trees, so every later launch
// finds `<dataDir>/ctm-plugin/trees/<sha12>/claude` already on disk (passes it to --plugin-dir).
//
// After that, a harness whose plugin lane is live has its PRISTINE legacy copies
// retired out of its skill roots (<root>/.ctm-retired/), so the plugin's `/ctm:<name>` is not shadowed
// by an older bare-name copy. Edited and user-authored copies are never touched.

const os = require('node:os');
const path = require('node:path');
const installer = require('./coding-cli-skill-installer');
const ctmPluginModule = require('./ctm-plugin');

let _latch = null;

function reportTo(report, error) {
  if (typeof report === 'function') report('managed-skills:boot', error);
}

/** The plugin lanes report an `(error, details)` pair and the boot's sink takes a
 *  `(scope, error, details)` triple, so the lane report is wrapped HERE. Before this, the raw sink was
 *  handed to the lane, which called it with one argument -- the Error landed in the SCOPE slot
 *  (truncated to 160 chars) and the message slot read `unknown error`. */
function laneReport(report) {
  return (error, details) => {
    if (typeof report === 'function') report('ctm-plugin', error, details);
  };
}

function logEntry(entry, log) {
  const plan = entry && entry.plan;
  const result = entry && entry.result;
  if (!plan) return;
  const who = `agent=${plan.agent} skill=${plan.name}`;
  if (result && result.written && plan.action === 'update') {
    log(`[managed-skills] updated ${who} ${plan.installedVersion}→${plan.bundledVersion} (boot)`);
  } else if (plan.action === 'edited') {
    log(`[managed-skills] kept edited copy ${who} installed=${plan.installedVersion} bundled=${plan.bundledVersion}`);
  } else if (plan.action === 'newer') {
    log(`[managed-skills] kept newer copy ${who} installed=${plan.installedVersion} bundled=${plan.bundledVersion}`);
  } else if (result && result.skipped === 'write_blocked_real_home' && plan.action === 'update') {
    log(`[managed-skills] skipped ${who}: real home is not writable from this instance`);
  }
}

// The real dependencies of the plugin step. The value fields are lazy so a module load never
// resolves the data dir or reads package.json, and so tests can inject a stub object instead.
// `ensure` goes through the module's shared memo (blocker fix): a boot restore that launched
// before this step asked for the tree already built it, so boot reuses that tree instead of a second one.
function defaultCtmPlugin() {
  return {
    ensure: () => ctmPluginModule.ensureDefaultCtmPluginTree(),
    gc: ctmPluginModule.gcCtmPluginTrees,
    enabled: ctmPluginModule.ctmPluginEnabled,
    writeMarketplace: ctmPluginModule.writeCodexMarketplace,
    syncCodex: ctmPluginModule.syncCodexCtmPlugin,
    // The Claude USER-scope lane (a `claude` CTM does not launch). Both are plain functions so a
    // caller's stub object replaces them directly.
    writeClaudeMarketplace: ctmPluginModule.writeClaudeMarketplace,
    syncClaudeUser: ctmPluginModule.syncClaudeUserCtmPlugin,
    // The legacy-copy sweep and the status sink it publishes to. Both are plain functions (not
    // lazy thunks like the value fields above), so a caller's stub object replaces them directly.
    retire: installer.retireLegacyManagedCopies,
    setRetired: ctmPluginModule.setRetiredSkillCopies,
    get dataDir() { return require('./data-dir').getDataDir(); },
    get packageVersion() { return require('../package.json').version; },
  };
}

function resolveDependency(value) {
  return typeof value === 'function' ? value() : value;
}

/**
 * Materialise the content-addressed plugin tree once per boot,
 * sweep old trees, then point the Codex marketplace at this tree and let the `codex` CLI install the
 * plugin when its version moved. Skipped entirely when the lane is off (`enabled()` false) or when the
 * caller injects `null`. THROWS to the caller: `run` REPORTS and boots on (a missing tree only costs
 * the launch flag).
 *
 * The Codex and Claude sub-steps run only when the injected plugin exposes both of their collaborators
 * (the real module always does), so a caller that stubs only the tree step keeps the behaviour.
 *
 * No `isMcpConfigured` -- the plugin lanes have no Memda-MCP precondition any more.
 *
 * @returns {Promise<?{tree: object, codex: ?object, claudeUser: ?object}>} null when the lane is off /
 *   skipped; `codex`/`claudeUser` are the sync outcomes, null when the caller's plugin exposes no
 *   collaborators for that lane.
 */
async function runCtmPluginStep({ plugin, log, report, isPrimary }) {
  if (!plugin) return null;
  const enabled = resolveDependency(plugin.enabled);
  if (enabled === false) return null;
  const dataDir = resolveDependency(plugin.dataDir);
  const packageVersion = resolveDependency(plugin.packageVersion);
  const tree = await plugin.ensure({ dataDir, packageVersion });
  log(`[managed-skills] ctm plugin tree ${tree.sha12} (${tree.skills.join(',')})`);
  await plugin.gc({ dataDir, currentSha12: tree.sha12, report: (error) => reportTo(report, error) });
  let codex = null;
  if (typeof plugin.writeMarketplace === 'function' && typeof plugin.syncCodex === 'function') {
    // The marketplace is rewritten every boot (it is a stable folder pointing at the CURRENT
    // tree) and the install is version-gated inside syncCodexCtmPlugin, which never throws. A THROWING
    // marketplace write (the win32 junction `UNKNOWN` this fix is about, and any other I/O failure) is
    // caught HERE as the Codex lane's own row, so one harness's failure can never skip the other lane's
    // install or report (the Claude row disappeared when this throw escaped the whole step).
    try {
      const { marketplaceDir } = await plugin.writeMarketplace({ dataDir, tree });
      codex = await plugin.syncCodex({ tree, marketplaceDir, isPrimary, log, report: laneReport(report) });
    } catch (error) {
      // REPORT: the Codex lane failed; its row is reported and the Claude lane below still runs.
      reportTo(report, error);
    }
  }
  let claudeUser = null;
  if (typeof plugin.writeClaudeMarketplace === 'function' && typeof plugin.syncClaudeUser === 'function') {
    // Same shape as the Codex lane -- one stable claude marketplace folder pointing at the
    // CURRENT tree, version-gated inside syncClaudeUserCtmPlugin, which never throws. Isolated the same
    // way, so a Claude failure reports its OWN row and never discards the Codex outcome above.
    try {
      const { marketplaceDir } = await plugin.writeClaudeMarketplace({ dataDir, tree, report: laneReport(report) });
      claudeUser = await plugin.syncClaudeUser({ tree, marketplaceDir, isPrimary, log, report: laneReport(report) });
    } catch (error) {
      // REPORT: the Claude lane failed; its row is reported independently of the Codex lane.
      reportTo(report, error);
    }
  }
  return { tree, codex, claudeUser };
}

/** The sync outcomes that mean "this harness's plugin lane is live on this machine". The
 *  Claude user-scope lane answers with the same actions plus `enabled`. */
const PLUGIN_LANE_ACTIVE = new Set(['noop', 'installed', 'updated', 'enabled']);

/**
 * Once a harness's plugin lane
 * is live, move that harness's pristine legacy skill copies out of its skill roots (the installer owns
 * the classification and the "pristine only" rule; `edited`/user folders are never touched).
 *
 * claude: only when the user-scope sync outcome was `noop`/`installed`/`updated` -- a plain
 * terminal `claude` reads the USER-scope plugin, so a `skipped` outcome (or no Claude lane at all)
 * means its legacy copies must stay, or a session CTM does not launch loses `/delegate`. codex: only
 * when the Codex sync outcome was `noop`/`installed`/`updated` -- a `skipped` outcome means Codex does
 * NOT yet read the plugin, so its copies must stay. The `.agents/skills` root is Codex's second skill
 * root on this machine, so it is swept with the same call.
 *
 * Failure is REPORTED, never fatal: boot resolves either way, and the rows land in the plugin status
 * Does nothing when the caller's plugin exposes no `retire` (a stub harness).
 */
async function runRetireStep({ plugin, pluginStep, isPrimary, log, report }) {
  if (!pluginStep || typeof plugin.retire !== 'function') return;
  const jobs = [];
  if (pluginStep.claudeUser && PLUGIN_LANE_ACTIVE.has(pluginStep.claudeUser.action)) {
    jobs.push({ agent: 'claude', roots: [installer.skillsRootFor('claude')] });
  }
  if (pluginStep.codex && PLUGIN_LANE_ACTIVE.has(pluginStep.codex.action)) {
    jobs.push({
      agent: 'codex',
      roots: [installer.skillsRootFor('codex'), path.join(os.homedir(), '.agents', 'skills')],
    });
  }
  if (!jobs.length) return;
  const retired = { claude: [], codex: [] };
  for (const job of jobs) {
    let rows;
    try {
      rows = await plugin.retire({ agent: job.agent, roots: job.roots, isPrimary, log });
    } catch (error) {
      // REPORT: the sweep is best-effort maintenance; a throwing one must not block boot.
      reportTo(report, error);
      continue;
    }
    retired[job.agent] = Array.isArray(rows) ? rows : [];
    for (const row of retired[job.agent]) {
      if (row && row.error) reportTo(report, new Error(`legacy retire ${job.agent}/${row.name}: ${row.error}`));
    }
  }
  if (typeof plugin.setRetired === 'function') {
    try {
      plugin.setRetired(retired);
    } catch (error) {
      // REPORT: the status sink is cosmetic; the copies were already moved.
      reportTo(report, error);
    }
  }
}

async function run({ isPrimary, sync, broadcast, log, report, ctmPlugin, isMcpConfigured }) {
  // With the plugin lane on, claude and codex load CTM's skills from the plugin, so the boot
  // refresh stops creating legacy copies for them and only dsh keeps the copy installer.
  //
  // `isMcpConfigured` is no longer a plugin-lane gate. Its ONE remaining consumer is the
  // dsh legacy copy lane below (the installer's own create gate), which is why the parameter
  // stays in this signature and in scheduleManagedSkillsRefreshAtBoot (01-ws-outbound.js passes it).
  const laneOn = resolveDependency(ctmPluginModule.ctmPluginEnabled) !== false;
  const syncArgs = laneOn
    ? { mode: 'boot', isPrimary, agents: ['dsh'], isMcpConfigured }
    : { mode: 'boot', isPrimary, isMcpConfigured };
  let outcome;
  try {
    outcome = await sync(syncArgs);
  } catch (error) {
    // REPORT: boot maintenance is best-effort; a failing sync must never block boot.
    reportTo(report, error);
    return { results: [], wrote: false };
  }
  const results = outcome && Array.isArray(outcome.results) ? outcome.results : [];
  const wrote = Boolean(outcome && outcome.wrote);
  for (const entry of results) {
    try {
      if (entry && entry.error) {
        // The installer's error text already leads with "<agent>/<skill>", so a plan that never formed still names its target.
        const agent = entry.plan ? entry.plan.agent : 'unknown';
        const name = entry.plan ? entry.plan.name : 'unknown';
        reportTo(report, new Error(`agent=${agent} skill=${name}: ${entry.error}`));
      } else {
        logEntry(entry, log);
      }
    } catch (error) {
      // REPORT: a throwing log sink must not stop the remaining entries.
      reportTo(report, error);
    }
  }
  if (wrote && typeof broadcast === 'function') {
    try {
      broadcast();
    } catch (error) {
      // REPORT: a failed browser refresh hint is cosmetic; the write already happened.
      reportTo(report, error);
    }
  }
  const plugin = ctmPlugin === undefined ? defaultCtmPlugin() : ctmPlugin;
  let pluginStep = null;
  try {
    pluginStep = await runCtmPluginStep({ plugin, log, report, isPrimary });
  } catch (error) {
    // REPORT: the plugin tree is a launch-time convenience (passes the flag only when it
    // exists); a build failure must never block boot or the sync above.
    reportTo(report, error);
  }
  try {
    await runRetireStep({ plugin, pluginStep, isPrimary, log, report });
  } catch (error) {
    // REPORT: retirement is best-effort -- a throwing sweep must never block boot.
    reportTo(report, error);
  }
  return { results, wrote };
}

// Deliberately not `async`: an async wrapper would hand every caller a fresh promise, and the latch
// contract is that concurrent and repeat calls get the SAME promise. run() never rejects.
//
// `ctmPlugin` is the plugin-lane dependency: omitted -> the real lib/ctm-plugin.js
// module, `null` -> the plugin step is skipped, an object -> the caller's stubs
// (`{ensure, gc, enabled, dataDir, packageVersion}`, for the Codex lane `{writeMarketplace, syncCodex}`,
// for the Claude user-scope lane `{writeClaudeMarketplace, syncClaudeUser}` and for the
// retirement sweep `{retire, setRetired}`). `isMcpConfigured` is the same `(agent) => boolean` gate the
// installer and the box's Codex install use; the plugin lanes no longer read it, so it now
// reaches only the dsh legacy copy sync below.
function scheduleManagedSkillsRefreshAtBoot({
  isPrimary,
  sync = installer.syncManagedSkills,
  broadcast = null, // () => void; server.js passes broadcastDataChanged('managed-skills', 'changed')
  log = console.log,
  report,
  ctmPlugin,
  isMcpConfigured, // forwarded to the dsh legacy copy sync; no plugin lane reads it any more
} = {}) {
  if (_latch) return _latch;
  _latch = run({ isPrimary, sync, broadcast, log, report, ctmPlugin, isMcpConfigured });
  return _latch;
}

/** Test-only: clear the one-shot latch so each test gets a fresh run. */
function _resetManagedSkillsBootLatchForTests() { _latch = null; }

module.exports = { scheduleManagedSkillsRefreshAtBoot, _resetManagedSkillsBootLatchForTests };
