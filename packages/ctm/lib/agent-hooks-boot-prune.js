// One-shot boot hook: prune stale + duplicate Claude Code hook entries from
// ~/.claude/settings.json (and migrate a stranded Codex notify key in ~/.codex/config.toml), but only on the real primary instance. Dev/test
// instances must never touch the user's real settings file — that's
// enforced by the isPrimary gate the caller (server.js) computes via
// isPrimaryInstance() from lib/ctm-boot-lifecycle.
//
// _resumeShadowAfterBoot() (server.js) is re-entrant — 3 callers plus a
// 120s safety timer can all reach the prune call site — so a module-level
// promise latch makes sure pruneClaudeHooks() actually runs at most once per
// process: every call after the first returns the SAME in-flight/settled
// promise instead of starting a second concurrent write. (Belt-and-braces:
// pruneClaudeHooks()'s own tmp file name is additionally unique per call.)
//
// Never throws, never blocks boot: any failure is routed to the caller's
// error sink (`report`) and swallowed here.

const { pruneClaudeHooks, pruneCodexNotify } = require('./agent-hooks-prune');

/**
 * Rewrite CTM's own `outdated` hook entries to the current plan. `missing`, `installed`, terminal and
 * error states are left alone (an unmanaged OpenCode plugin reports `missing` + error and is never touched).
 * Primary instance only: a dev instance has another port and must not rewrite the user's hook files.
 */
function refreshOutdatedHooks({ agents, port, isPrimary = true, hookStatus, install, log = console.log, report } = {}) {
  const refreshed = [];
  if (!isPrimary) return refreshed;
  for (const agent of agents || []) {
    try {
      const status = hookStatus(agent, port);
      if (!status || status.state !== 'outdated' || status.error) continue;
      install(agent, port);
      refreshed.push(agent);
      log(`[agent-hooks] refreshed agent=${agent}`);
    } catch (error) {
      // REPORT: hook refresh is best-effort maintenance.
      if (typeof report === 'function') report('agent-hooks:refresh', error);
    }
  }
  return refreshed;
}

let _latch = null;

async function scheduleClaudeHookPruneAtBoot({
  port,
  isPrimary,
  claudeSettingsPath,
  codexConfigPath,
  prune = pruneClaudeHooks,
  pruneCodex = pruneCodexNotify,
  refresh = null, // () => void; server.js passes the refreshOutdatedHooks call, tests that do not opt in never touch hook files
  log = console.log,
  report,
} = {}) {
  if (!isPrimary) return;
  if (_latch) return _latch;
  // Two independent best-effort steps: a failure in one must not skip the other.
  const step = async (name, fn) => {
    try { await fn(); }
    catch (error) {
      // REPORT: prune is best-effort maintenance; a failure here must never block boot.
      if (typeof report === 'function') report(name, error);
    }
  };
  _latch = (async () => {
    await step('agent-hooks:prune', async () => {
      const result = await prune({ ownPort: port, settingsPath: claudeSettingsPath });
      if (result && result.changed) {
        log(`[agent-hooks] pruned ${result.removedStale} stale and ${result.removedDuplicates} duplicate Claude hook entries (${result.kept} kept)`);
        for (const r of (result.removed || [])) log(`[agent-hooks]   removed ${r.reason} ${r.event}: ${r.command}`);
      }
    });
    await step('agent-hooks:prune-codex', async () => {
      const codex = await pruneCodex({ configPath: codexConfigPath });
      if (codex && codex.changed) {
        log(`[agent-hooks] migrated ${codex.removed.length} stranded Codex notify key(s) to the top level of config.toml`);
        for (const r of codex.removed) log(`[agent-hooks]   moved [${r.table}] ${r.line}`);
      }
    });
    if (typeof refresh === 'function') await step('agent-hooks:refresh', async () => { await refresh(); });
  })();
  return _latch;
}

/** Test-only: clear the one-shot latch so each test gets a fresh run. */
function _resetClaudeHookPruneLatchForTests() { _latch = null; }

module.exports = { scheduleClaudeHookPruneAtBoot, refreshOutdatedHooks, _resetClaudeHookPruneLatchForTests };
