// Startup prune for stale + duplicate Claude Code hook entries in
// ~/.claude/settings.json.
//
// Every checkout/build and every dev instance calls
// agent-hooks-installer.install('claude-code', port), which writes its own
// hook commands into the settings file. That's fine while the process that
// installed it is alive, but nothing ever uninstalls a dev instance that
// gets killed by port (not through uninstall()), and nothing dedupes exact
// repeats from repeated installs of the same build. Left unattended, the
// file accumulates: entries for worktrees that no longer exist (Claude
// prints a stop-hook MODULE_NOT_FOUND error on every turn), entries for dev
// ports with nothing listening, and exact duplicates.
//
// planPruneClaudeHooks() is the pure decision function: given parsed
// settings + three predicates (does the hook script still exist on disk? is
// the port still listening? which port is "us"?), it returns the pruned
// settings object plus counts. A matcher group can be mixed (a CTM hook
// alongside a user's own hook in the same `hooks: [...]` array) — only the
// CTM sub-entries inside it are ever touched; the group itself is dropped
// only once every hook it held is gone.
//
// OWN-PORT ENTRIES ARE NEVER STALE: an entry on THIS CTM's own port is
// its own install, possibly recorded at a path that no longer exists (a repo
// rename/move). It is kept so the post-prune refresh step
// (agent-hooks-boot-prune.js refreshOutdatedHooks — which rewrites `outdated`
// entries only) repairs it to the current path, instead of the prune deleting it
// and leaving the host with no status hooks at all.
//
// pruneClaudeHooks() is the fully
// async I/O wrapper that reads the real file, probes real ports over
// loopback, and writes back atomically only when something actually
// changed — no sync fs calls anywhere on this path, since it runs on the
// CTM primary's main thread at boot.
//
// Kept as a separate module (not folded into agent-hooks-installer.js) so
// that file's line-count ratchet (lint/file-size-baseline.json) doesn't have
// to move for a from-scratch feature — this module reuses its helpers
// (readClaudeSettingsAsync, expandHome) instead of
// duplicating the settings-file path/parse logic.

const fs = require('fs');
const path = require('path');
const net = require('net');
const { readClaudeSettingsAsync } = require('./agent-hooks-installer');
const { migrateCodexNotify, backupCodexConfig } = require('./agent-hooks-codex-toml');

/** Match `node "<dir>/claude-hook.js" <port> <route>` (older entries lack __ctmMarker). */
const CLAUDE_HOOK_COMMAND_RE = /^node\s+("[^"]*"|\S+)\s+(\d+)\s+\S+\s*$/;

function parseCtmHookCommand(command) {
  if (typeof command !== 'string') return null;
  const m = command.match(CLAUDE_HOOK_COMMAND_RE);
  if (!m) return null;
  let scriptPath = m[1];
  if (scriptPath.startsWith('"') && scriptPath.endsWith('"')) {
    try { scriptPath = JSON.parse(scriptPath); }
    catch { scriptPath = scriptPath.slice(1, -1); } // HANDLE: malformed quoting, fall back to a naive strip
  }
  if (!scriptPath.endsWith('claude-hook.js')) return null;
  return { scriptPath, port: Number(m[2]) };
}

/**
 * Claude's win32 EXEC form — `{command: <node.exe>, args: ['…claude-hook.js',
 * '<port>', '<route>']}` — carries no command string, so `parseCtmHookCommand` can never see it.
 * Ours is `args[0]` ending in `claude-hook.js` with `args[1]` the port; a user's own entry with an
 * `args` array that does not name our script is left alone.
 */
function parseCtmExecHook(hk) {
  if (!hk || typeof hk !== 'object' || !Array.isArray(hk.args)) return null;
  const scriptPath = String(hk.args[0] === undefined ? '' : hk.args[0]);
  if (!scriptPath.endsWith('claude-hook.js')) return null;
  const port = Number(hk.args[1]);
  if (!Number.isInteger(port)) return null;
  return { scriptPath, port };
}

/**
 * Classify a single Claude settings.json hook object (pure parse, no
 * predicates). Returns null if it isn't a recognizable CTM hook, else
 * { port, scriptPath }. A valid __ctmMarker always wins over parsing the
 * command shape — the marker is authoritative when present.
 */
function classifySingleHook(hk) {
  if (!hk) return null;
  if (typeof hk.__ctmMarker === 'string') {
    const m = hk.__ctmMarker.match(/^ctm:(\d+):(.+)$/);
    if (m) return { port: Number(m[1]), scriptPath: path.join(m[2], 'claude-hook.js') };
  }
  return parseCtmHookCommand(hk.command) || parseCtmExecHook(hk);
}

/** Every recognizable CTM hook inside one matcher group, as { port, scriptPath }. */
function ctmHooksInGroup(group) {
  if (!group || !Array.isArray(group.hooks)) return [];
  const out = [];
  for (const hk of group.hooks) {
    const info = classifySingleHook(hk);
    if (info) out.push(info);
  }
  return out;
}

/**
 * Pure prune planner. Never touches the filesystem or network — `scriptExists`
 * and `portListening` are injected predicates so this stays unit-testable.
 * Within one matcher group: a CTM hook on an OTHER port is removed when
 * `scriptExists(scriptPath) === false` or `portListening(port) === false`; any
 * non-CTM hook in the same group is never touched. A group that becomes empty is
 * dropped. A group made up ENTIRELY of CTM hooks (no user hook mixed in) is
 * additionally deduped against other such groups with the same matcher + same
 * (command, timeout) hook list, keeping the first. Drops an event key entirely
 * only if every group it held was pure-CTM and all were removed.
 *
 * OWN-PORT RULE: a hook whose `port === ownPort` is never stale — not even when
 * its script path is gone. Such an entry is this CTM's OWN install, recorded at
 * some earlier path, and `agent-hooks-installer.js` `isOwnClaudeHook()` treats
 * ANY checkout's claude-hook.js on this port as ours ("one CTM per port, last
 * installer wins"), so `hookStatus` classifies it `outdated`, never foreign.
 * Deleting it here would repeat a past prune bug: a prune removed every
 * own-port entry, the state flipped to `missing`, and the post-prune
 * `refreshOutdatedHooks` (which only rewrites `outdated`) then had nothing left
 * to repair — `~/.claude/settings.json` ended at `"hooks": {}`. Keeping the
 * entry lets that existing refresh step rewrite it to the current path, so every
 * future path move self-repairs at the next boot.
 */
function planPruneClaudeHooks(data, { scriptExists, portListening, ownPort }) {
  let removedStale = 0;
  let removedDuplicates = 0;
  let kept = 0;
  let changed = false;
  const removed = []; // { event, command, reason } — what the boot log reports

  const sourceHooks = data && typeof data === 'object' ? data.hooks : null;
  if (!sourceHooks || typeof sourceHooks !== 'object') {
    return { data, removedStale: 0, removedDuplicates: 0, kept: 0, removed, changed: false };
  }

  const hooksOut = {};
  for (const [eventName, entries] of Object.entries(sourceHooks)) {
    if (!Array.isArray(entries)) { hooksOut[eventName] = entries; continue; }
    if (entries.length === 0) { hooksOut[eventName] = entries; continue; }

    let allGroupsPureCtm = true;
    const seenSignatures = new Set();
    const keptEntries = [];
    for (const group of entries) {
      if (!group || !Array.isArray(group.hooks)) { keptEntries.push(group); allGroupsPureCtm = false; continue; }

      let sawNonCtm = false;
      let sawCtm = false;
      const survivingHooks = [];
      for (const hk of group.hooks) {
        const info = classifySingleHook(hk);
        if (!info) { sawNonCtm = true; survivingHooks.push(hk); continue; }
        sawCtm = true;
        // An OTHER-port entry is stale on a missing script or a dead port; an own-port
        // entry is this CTM's own install at a possibly-old path and is left for the
        // post-prune refresh to rewrite (see the own-port rule above). Never mark it stale.
        const isStale = info.port !== ownPort
          && (scriptExists(info.scriptPath) === false || portListening(info.port) === false);
        if (isStale) { removedStale++; changed = true; removed.push({ event: eventName, command: hk.command, reason: 'stale' }); continue; }
        survivingHooks.push(hk);
      }

      if (!sawCtm) { keptEntries.push(group); allGroupsPureCtm = false; continue; } // pure user group
      if (sawNonCtm) {
        // Mixed group: at least one non-CTM hook always survives, so this
        // group is never dropped by staleness alone. Not eligible for the
        // whole-group duplicate collapse below (that's defined only for
        // groups made entirely of CTM hooks).
        allGroupsPureCtm = false;
        keptEntries.push(survivingHooks.every((h, i) => h === group.hooks[i]) && survivingHooks.length === group.hooks.length ? group : { ...group, hooks: survivingHooks });
        continue;
      }

      // Pure-CTM group.
      if (survivingHooks.length === 0) { changed = true; continue; } // every hook in it was stale
      const sig = JSON.stringify({
        matcher: group.matcher,
        // `args` is part of the identity — a win32 exec-form entry's `command` is the node
        // executable alone, so two ports would otherwise collapse into one "duplicate". A POSIX
        // entry has no `args`, and JSON.stringify drops the undefined key, so its signature is
        // byte-identical to before.
        hooks: survivingHooks.map((h) => ({ command: h && h.command, args: h && h.args, timeout: h && h.timeout })),
      });
      if (seenSignatures.has(sig)) {
        removedDuplicates++;
        changed = true;
        for (const h of survivingHooks) removed.push({ event: eventName, command: h && h.command, reason: 'duplicate' });
        continue;
      }
      seenSignatures.add(sig);
      keptEntries.push(survivingHooks.every((h, i) => h === group.hooks[i]) && survivingHooks.length === group.hooks.length ? group : { ...group, hooks: survivingHooks });
      kept++;
    }

    if (keptEntries.length === 0 && allGroupsPureCtm) {
      changed = true; // drop the key entirely
      continue;
    }
    hooksOut[eventName] = keptEntries;
  }

  if (!changed) return { data, removedStale: 0, removedDuplicates: 0, kept, removed, changed: false };
  return { data: { ...data, hooks: hooksOut }, removedStale, removedDuplicates, kept, removed, changed: true };
}

/** Probe 127.0.0.1:<port> once. ONLY a confirmed ECONNREFUSED counts as "not
 *  listening" — a connect timeout or any other error is inconclusive and
 *  fails SAFE toward "listening" (keep the entry rather than risk deleting a
 *  live dev instance's hooks on a slow/firewalled probe). Short-lived and
 *  unref'd — never holds boot or the event loop open. */
function probeClaudePruneCandidatePort(port, timeoutMs, { createSocket } = {}) {
  return new Promise((resolve) => {
    const socket = createSocket ? createSocket() : new net.Socket();
    socket.unref();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); }
      catch { /* expected: socket already closing/closed */ }
      resolve(result);
    };
    socket.setTimeout(timeoutMs); /* deadline-exempt: bounded socket-level connect timeout on an unref'd, single-use probe socket — destroyed in finish() the instant it fires, never a standing recovery timer */
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(true)); // inconclusive: fail safe, do not treat as absence
    socket.once('error', (err) => {
      if (err && err.code === 'ECONNREFUSED') { finish(false); return; }
      finish(true); // fail safe: unknown error, treat as listening
    });
    socket.connect(port, '127.0.0.1');
  });
}

/** Atomic replace (tmp file + rename) via fs.promises; the tmp name is unique per call. */
async function writeFileAtomic(target, text) {
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(tmpPath, text, 'utf8');
  try {
    await fs.promises.rename(tmpPath, target);
  } catch (renameError) {
    // RETHROW: the swap failed — clean up the orphaned tmp file, then surface
    // the original error so the caller (boot prune) can report it.
    try { await fs.promises.unlink(tmpPath); } catch { /* expected: tmp file may already be gone */ }
    throw renameError;
  }
}

/**
 * I/O wrapper: reads ~/.claude/settings.json (via agent-hooks-installer's
 * readClaudeSettingsAsync()), probes each non-own CTM port referenced in it
 * exactly once, checks each referenced hook script's existence exactly once
 * (fs.promises.access, precomputed like the port probes), applies
 * planPruneClaudeHooks(), and writes back atomically (tmp file + rename) via
 * fs.promises only when something changed. Throws (without writing) on
 * invalid JSON — the same descriptive error readClaudeSettingsAsync() already
 * throws. Fully async: no sync fs calls, matching the boot-time-only,
 * main-thread-safe convention this module is held to.
 */
async function pruneClaudeHooks({ ownPort, settingsPath, timeoutMs = 500 } = {}) {
  // settingsPath is REQUIRED (the caller passes the real path): no default-to-home, so a test that
  // forgets a stub cannot reach ~/.claude/settings.json.
  if (!settingsPath) return { skipped: true, reason: 'no-config-path', changed: false, removedStale: 0, removedDuplicates: 0, kept: 0, removed: [] };
  const { __path, data } = await readClaudeSettingsAsync(settingsPath);

  const portsToProbe = new Set();
  const scriptPathsToCheck = new Set();
  const sourceHooks = data && typeof data === 'object' ? data.hooks : null;
  if (sourceHooks && typeof sourceHooks === 'object') {
    for (const entries of Object.values(sourceHooks)) {
      if (!Array.isArray(entries)) continue;
      for (const group of entries) {
        for (const info of ctmHooksInGroup(group)) {
          scriptPathsToCheck.add(info.scriptPath);
          if (info.port !== ownPort) portsToProbe.add(info.port);
        }
      }
    }
  }

  const [listeningByPort, existsByPath] = await Promise.all([
    (async () => {
      const map = new Map();
      await Promise.all([...portsToProbe].map(async (port) => {
        map.set(port, await probeClaudePruneCandidatePort(port, timeoutMs));
      }));
      return map;
    })(),
    (async () => {
      const map = new Map();
      await Promise.all([...scriptPathsToCheck].map(async (p) => {
        const exists = await fs.promises.access(p, fs.constants.F_OK).then(() => true, () => false);
        map.set(p, exists);
      }));
      return map;
    })(),
  ]);

  const scriptExists = (p) => (existsByPath.has(p) ? existsByPath.get(p) : true); // fail safe: unknown path, keep
  const portListening = (port) => (listeningByPort.has(port) ? listeningByPort.get(port) : true);

  const plan = planPruneClaudeHooks(data, { scriptExists, portListening, ownPort });
  if (!plan.changed) {
    return { removedStale: plan.removedStale, removedDuplicates: plan.removedDuplicates, kept: plan.kept, removed: plan.removed, changed: false };
  }

  await writeFileAtomic(__path, JSON.stringify(plan.data, null, 2) + '\n');
  return { removedStale: plan.removedStale, removedDuplicates: plan.removedDuplicates, kept: plan.kept, removed: plan.removed, changed: true };
}

/**
 * Codex half of the boot prune: a CTM `notify = [...]` stranded under [otel] is scoped as
 * otel.notify and never fires, so move it to the top level of ~/.codex/config.toml. Writes only when
 * something moved; throws (without writing) if the file cannot be read.
 */
async function pruneCodexNotify({ configPath } = {}) {
  // configPath is REQUIRED: no default-to-home, so no test can reach the user's real config.
  if (!configPath) return { skipped: true, reason: 'no-config-path', changed: false, removed: [] };
  const target = configPath;
  let text;
  try { text = await fs.promises.readFile(target, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { changed: false, removed: [] }; // no Codex config, nothing to migrate
    throw e; // RETHROW: unreadable config is reported by the boot caller
  }
  const res = migrateCodexNotify(text);
  if (!res.removed.length) return { changed: false, removed: [] };
  backupCodexConfig(target);
  await writeFileAtomic(target, res.text);
  return { changed: true, moved: res.moved, removed: res.removed };
}

module.exports = { planPruneClaudeHooks, pruneClaudeHooks, pruneCodexNotify, classifySingleHook, probeClaudePruneCandidatePort };
