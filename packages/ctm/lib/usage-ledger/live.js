'use strict';

// The LIVE lane. One 5 s tick walks a
// bounded file set -- the roots main last reported, plus their subagent files (Claude)
// or mtime-recent siblings (Codex) -- and hands every file that moved since the last
// checkpoint to the ingestor. It never blocks on another file: a subagent file is
// read whether or not its root has been read yet.
//
// Runs inside workers/usage-ledger-worker.js only. This module has NO fs: directory
// listing is the injected `listDir`, implemented by the worker entrypoint (which IS
// auto-exempt from bin/main-thread-lint.js as a dedicated worker). Every transcript
// byte still comes from lib/transcript-source.js.

const path = require('node:path');

const { PARSER_VERSION } = require('./ingest');
const { claudeFileIdentity } = require('./claude-parse');
const SOURCE_QUEUE_CAP = 2000;
const SOURCE_BATCH_CAP = 200;
const PRIORITY_SOURCE_CAP = 400;
const DISCOVERY_ROOT_CAP = SOURCE_QUEUE_CAP + PRIORITY_SOURCE_CAP;
const OPEN_DISCOVERY_CAP = 32;
const KNOWN_SWEEP_LIMIT = 100;
const BACKGROUND_BYTES = 16 * 1024 * 1024;
const { statTranscriptSync } = require('../transcript-source');

const DEFAULT_LIVE_WINDOW_MS = 600000;
const DEFAULT_MAX_BYTES_PER_FILE = 4 * 1024 * 1024;
const MAX_ERRORS = 20;
const CODEX_ROLLOUT_RE = /^rollout-.*\.jsonl$/;
const CLAUDE_AGENT_RE = /^agent-.*\.jsonl$/;
const DSH_USAGE_FILE_RE = /\.jsonl$/i;
// Every provider this lane can be handed a root for. A root naming anything else is defaulted to
// 'claude' (the historical spelling) rather than silently admitted as itself.
const LIVE_PROVIDERS = new Set(['claude', 'codex', 'dsh']);

// `<...>/<sid>.jsonl` or `<...>/<sid>.jsonl.bak` -> `<...>/<sid>/subagents`.
function claudeSubagentsDir(rootPath) {
  return path.join(String(rootPath).replace(/\.jsonl(?:\.bak)?$/i, ''), 'subagents');
}

// The directory a source's SIBLING files live in, and the key that identifies it as a discovery root.
// Codex and dsh both scan one FLAT directory (Codex `sessions/`, dsh `<dataDir>/dsh-usage/`, whose
// file names are CTM session ids); Claude's siblings are the `<sid>/subagents` tree beside a root
// transcript. The key is prefixed per provider so a Codex sessions dir and a dsh dir can never
// collide.
function discoveryDirKey(provider, rootPath) {
  if (provider === 'codex') return `codex:${path.dirname(rootPath)}`;
  if (provider === 'dsh') return `dsh:${path.dirname(rootPath)}`;
  return claudeSubagentsDir(rootPath);
}

// The live-set roots array is caller-controlled -- one root per live
// terminal session plus one per live dsh session (server/parts/60-run-boot.js `liveRoots`).
// There is no other bound, so a pathological poster could hand the worker an arbitrarily
// large array every 5 s. 10 000 sits far above any realistic live-session count.
const MAX_LIVE_ROOTS = 10000;
// The client re-posts the same `live-set` every 5 s and the worker normalizes it twice per
// post, so the cap is reported once per distinct (kept, dropped) shape rather than every tick.
let lastRootCapWarning = '';

// A root list normalized to `{provider, path}` with the provider defaulted. Pure and
// exported so both the lane and the worker's change detector agree on one shape.
function normalizeRoots(next) {
  const roots = (Array.isArray(next) ? next : [])
    .filter((root) => root && typeof root.path === 'string' && root.path)
    .map((root) => ({ provider: LIVE_PROVIDERS.has(root.provider) ? root.provider : 'claude', path: root.path }));
  if (roots.length > MAX_LIVE_ROOTS) {
    const dropped = roots.length - MAX_LIVE_ROOTS;
    roots.length = MAX_LIVE_ROOTS;
    const warning = `[usage-ledger] live roots capped kept=${MAX_LIVE_ROOTS} dropped=${dropped}`;
    if (warning !== lastRootCapWarning) {
      lastRootCapWarning = warning;
      console.warn(warning);
    }
  }
  return roots;
}

// The identity of a root set: sorted `provider:path`. The worker fires its prompt
// immediate tick ONLY when this string changes -- the client re-posts the same set
// every 5 s, so comparing against the previous value is what keeps a steady state at
// one scheduled tick per period instead of two.
function rootsKey(roots) {
  return normalizeRoots(roots)
    .map((root) => `${root.provider}:${root.path}`)
    .sort()
    .join('\n');
}

/**
 * @param {{ingestor: object, store: object,
 *          listDir: (dir: string) => Array<{name: string, isFile: boolean, isDirectory: boolean}>,
 *          liveWindowMs?: number, maxBytesPerFile?: number, now?: () => number}} options
 *   `listDir` is required and injected: this module has no fs. It returns the entries
 *   of `dir` (or `[]` when the directory is absent) and never throws.
 */
function createLiveLane({
  ingestor,
  store,
  listDir,
  liveWindowMs = DEFAULT_LIVE_WINDOW_MS,
  maxBytesPerFile = DEFAULT_MAX_BYTES_PER_FILE,
  now = Date.now,
  isShedding = () => false,
} = {}) {
  if (typeof listDir !== 'function') {
    throw new TypeError('createLiveLane: listDir(dir) is required (this module has no fs)');
  }
  let roots = [];
  const discoveryRoots = new Map();
  let knownCursor = 0;
  const pending = new Map();
  const priority = new Map();
  function discoveryRoot(source) {
    if (source.provider === 'codex') return null; // inactive Codex sources are supplied by the native catalog
    // dsh has no catalog of its own: one flat directory holds every session's file, so ANY dsh root
    // (the source itself, or a file the caller requested) makes the whole directory discoverable.
    if (source.provider === 'dsh') return { ...source, key: discoveryDirKey('dsh', source.path) };
    const identity = claudeFileIdentity(source.path);
    return identity && !identity.agentId ? { ...source, key: claudeSubagentsDir(source.path) } : null;
  }
  function enqueueDiscovery(source, { active = false, urgent = false } = {}) {
    const root = (source.provider === 'codex' || source.provider === 'dsh') && active
      ? { ...source, key: discoveryDirKey(source.provider, source.path) }
      : discoveryRoot(source);
    if (!root) return true;
    const previous = discoveryRoots.get(root.key);
    if (previous) { previous.active ||= active; previous.urgent ||= urgent; return true; }
    if (discoveryRoots.size >= (active || urgent ? DISCOVERY_ROOT_CAP : SOURCE_QUEUE_CAP)) return false;
    discoveryRoots.set(root.key, { ...root, active, urgent, iterator: null, retained: null });
    return true;
  }
  function requestSources(sources, { priority: urgent = false } = {}) {
    const queue = urgent ? priority : pending;
    const cap = urgent ? PRIORITY_SOURCE_CAP : SOURCE_QUEUE_CAP;
    const result = (accepted) => ({ accepted, backlog: pending.size + priority.size, priorityBacklog: priority.size, catalogBacklog: pending.size, discoveryBacklog: discoveryRoots.size });
    if (!Array.isArray(sources) || sources.length > SOURCE_BATCH_CAP) return result(false);
    if (sources.some((source) => !source || typeof source.path !== 'string' || !path.isAbsolute(source.path) || !LIVE_PROVIDERS.has(source.provider))) return result(false);
    const normalized = normalizeRoots(sources);
    const fresh = normalized.filter((source) => !queue.has(source.path) && (urgent || !priority.has(source.path)));
    if (queue.size + new Set(fresh.map((source) => source.path)).size > cap) return result(false);
    const newDirs = new Set(normalized.map(discoveryRoot).filter(Boolean).map((root) => root.key).filter((key) => !discoveryRoots.has(key)));
    if (newDirs.size && discoveryRoots.size + newDirs.size > (urgent ? DISCOVERY_ROOT_CAP : SOURCE_QUEUE_CAP)) return result(false);
    for (const source of normalized) {
      enqueueDiscovery(source, { urgent });
      if (urgent) pending.delete(source.path);
      if (urgent || !priority.has(source.path)) queue.set(source.path, source);
    }
    return result(true);
  }
  const errors = [];
  // The file set of the last tick, so the BACKFILL job (same thread) can skip files that
  // LIVE already owns.
  let current = new Set();

  function setRoots(next) {
    roots = normalizeRoots(next);
    const activeDirs = new Set(roots.map((root) => discoveryDirKey(root.provider, root.path)));
    for (const entry of discoveryRoots.values()) entry.active = activeDirs.has(entry.key);
    for (const root of roots) enqueueDiscovery(root, { active: true });
  }

  function reportError(filePath, message, at) {
    errors.push({ path: filePath, message: String(message).slice(0, 300), at });
    while (errors.length > MAX_ERRORS) errors.shift();
  }

  // The deduplicated candidate set, each entry stat'ed once so the sort and the
  // ingest guard agree on one view of the file.
  function* discover(root) {
    function* entries(dir) {
      try { yield* (typeof listDir.iterate === 'function' ? listDir.iterate(dir) : listDir(dir)); }
      catch (err) { reportError(dir, err.message || err, now()); }
    }
    {
      yield null; // one root-work unit even when its directories do not exist
      // Codex and dsh both list ONE flat directory; Claude's siblings live in `<sid>/subagents`.
      // `recentOnly` keeps the Codex sessions tree bounded to recently touched rollouts -- a dsh
      // usage directory holds one small file per session, so every file in it is worth a stat.
      const dir = root.provider === 'codex' || root.provider === 'dsh'
        ? path.dirname(root.path)
        : claudeSubagentsDir(root.path);
      const fileRe = root.provider === 'codex' ? CODEX_ROLLOUT_RE
        : (root.provider === 'dsh' ? DSH_USAGE_FILE_RE : CLAUDE_AGENT_RE);
      for (const entry of entries(dir)) {
        yield entry.isFile && fileRe.test(entry.name)
          ? { provider: root.provider, path: path.join(dir, entry.name), recentOnly: root.provider === 'codex' } : null;
      }
      if (root.provider === 'codex' || root.provider === 'dsh') return; // no `workflows/` walk: flat only
      const workflows = path.join(dir, 'workflows');
      for (const workflow of entries(workflows)) {
        yield null;
        if (!workflow.isDirectory) continue;
        for (const entry of entries(path.join(workflows, workflow.name))) {
          yield entry.isFile && CLAUDE_AGENT_RE.test(entry.name)
            ? { provider: root.provider, path: path.join(workflows, workflow.name, entry.name) } : null;
        }
      }
    }
  }

  function candidates() {
    const byPath = new Map();
    const add = (source) => {
      if (byPath.has(source.path)) return;
      try {
        const st = statTranscriptSync(source.path);
        if (st.state !== 'missing' && (!source.recentOnly || st.mtimeMs >= now() - liveWindowMs)) byPath.set(source.path, { ...source, size: st.size, mtimeMs: st.mtimeMs });
      } catch (err) { reportError(source.path, err.message || err, now()); }
    };
    for (const root of roots) add(root);
    for (const root of roots) enqueueDiscovery(root, { active: true });
    for (let i = 0; i < KNOWN_SWEEP_LIMIT; i += 1) {
      const entries = [...discoveryRoots.values()].filter((entry) => entry.active || !isShedding());
      const totalOpen = [...discoveryRoots.values()].filter((entry) => entry.iterator).length;
      const choose = (urgent) => {
        const matching = entries.filter((entry) => Boolean(entry.active || entry.urgent) === urgent);
        const open = matching.filter((entry) => entry.iterator).length;
        // Reserve half the physical cursor slots for each lane so a huge catalog
        // directory cannot prevent a newly requested/active root from starting.
        return (totalOpen < OPEN_DISCOVERY_CAP && open < OPEN_DISCOVERY_CAP / 2 ? matching.find((entry) => !entry.iterator) : null)
          || matching.find((entry) => entry.iterator);
      };
      const entry = choose(i % 2 === 0) || choose(i % 2 !== 0);
      if (!entry) break;
      if (!entry.iterator) entry.iterator = discover(entry);
      const next = entry.retained ? { value: entry.retained, done: false } : entry.iterator.next();
      if (next.done) { discoveryRoots.delete(entry.key); continue; }
      entry.retained = null;
      if (next.value) {
        if (entry.active) add(next.value);
        else if (!requestSources([next.value], { priority: entry.urgent }).accepted) entry.retained = next.value;
      }
      // A bounded work unit always yields to the next root, including blocked queues.
      discoveryRoots.delete(entry.key); discoveryRoots.set(entry.key, entry);
    }
    return [...byPath.values()];
  }

  function close() { for (const entry of discoveryRoots.values()) entry.iterator?.return?.(); discoveryRoots.clear(); }

  function tick() {
    let files = [];
    files = candidates();
    const active = new Set(files.map((file) => file.path));
    const paused = isShedding();
    const priorityLimit = paused ? 0 : Math.min(50, priority.size);
    const remaining = KNOWN_SWEEP_LIMIT - priorityLimit;
    const knownLimit = pending.size ? Math.ceil(remaining / 2) : remaining;
    const known = !paused && typeof store.listKnownFiles === 'function' ? store.listKnownFiles(knownCursor, knownLimit) : [];
    if (!paused) knownCursor = known.length < knownLimit ? 0 : known[known.length - 1].file_id;
    const background = new Map(paused ? [] : [...priority].slice(0, priorityLimit).map(([key, source]) => [key, { ...source, priorityQueued: true }]));
    if (!paused) for (const [key, source] of [...pending].slice(0, remaining - knownLimit)) if (!background.has(key)) background.set(key, source);
    for (const row of known) {
      enqueueDiscovery({ path: row.source_path, provider: row.provider });
      if (!background.has(row.source_path)) background.set(row.source_path, { path: row.source_path, provider: row.provider });
    }
    const hasFairBackground = [...background.values()].some((source) => !source.priorityQueued);
    for (const source of [...background.values()].slice(0, KNOWN_SWEEP_LIMIT)) {
      if (active.has(source.path)) continue;
      try {
        const st = statTranscriptSync(source.path);
        if (st.state !== 'missing') files.push({ ...source, size: st.size, mtimeMs: st.mtimeMs, background: true });
        else { pending.delete(source.path); priority.delete(source.path); }
      } catch (err) { reportError(source.path, err.message || err, now()); pending.delete(source.path); priority.delete(source.path); }
    }
    // Publish this tick's file set for the backfill's isLiveClaimed probe.
    current = new Set(files.map((file) => file.path));
    let filesIngested = 0;
    let calls = 0;
    let bytes = 0;
    let backgroundBytes = 0;
    let priorityBytes = 0;
    let lagMs = 0;

    for (const file of files) {
      if (file.priorityQueued && hasFairBackground && priorityBytes >= BACKGROUND_BYTES / 2) continue;
      if (file.background && backgroundBytes >= BACKGROUND_BYTES) {
        const remainingKnown = known.filter((row) => files.slice(files.indexOf(file)).some((candidate) => candidate.path === row.source_path));
        if (remainingKnown.length) knownCursor = remainingKnown[0].file_id - 1;
        break;
      }
      try {
        const row = store.getFile(file.path);
        const changed = !row
          || file.size !== row.size_seen
          || Math.round(file.mtimeMs) !== row.mtime_ms
          || row.status !== 'current'
          || row.parser_version !== PARSER_VERSION;
        if (changed) {
          const result = ingestor.ingestFile(file.path, { maxBytes: Math.min(maxBytesPerFile, file.background ? BACKGROUND_BYTES - backgroundBytes : maxBytesPerFile) });
          filesIngested += 1;
          calls += result.calls;
          bytes += result.bytes;
          if (file.background) backgroundBytes += result.bytes;
          if (file.priorityQueued) priorityBytes += result.bytes;
        } else if (ingestor.refreshMetadata) ingestor.refreshMetadata(file.path);
        const checkpoint = store.getFile(file.path);
        const wasPriority = priority.has(file.path);
        pending.delete(file.path); priority.delete(file.path);
        const queue = wasPriority ? priority : pending;
        const cap = wasPriority ? PRIORITY_SOURCE_CAP : SOURCE_QUEUE_CAP;
        if (checkpoint && checkpoint.status === 'pending' && queue.size < cap) queue.set(file.path, { path: file.path, provider: file.provider });
      } catch (err) {
        // REPORT: one bad file never stops the sweep; the ring keeps the last 20.
        reportError(file.path, (err && err.message) || err, now());
        for (const queue of [priority, pending]) if (queue.has(file.path)) { const retry = queue.get(file.path); queue.delete(file.path); queue.set(file.path, retry); }
      }
      const settled = store.getFile(file.path);
      if (!settled || settled.read_offset < settled.size_seen) {
        lagMs = Math.max(lagMs, Math.max(0, now() - file.mtimeMs));
      }
    }

    return { filesChecked: files.length, filesIngested, calls, bytes, errors: errors.slice(), lagMs, backlog: pending.size + priority.size, priorityBacklog: priority.size, catalogBacklog: pending.size, discoveryBacklog: discoveryRoots.size, knownCursor, knownChecked: known.length, byteBudgetIsSoft: true };
  }

  return { setRoots, requestSources, tick, close, currentFiles: () => current };
}

module.exports = { SOURCE_QUEUE_CAP, SOURCE_BATCH_CAP, PRIORITY_SOURCE_CAP, DISCOVERY_ROOT_CAP, OPEN_DISCOVERY_CAP, KNOWN_SWEEP_LIMIT, BACKGROUND_BYTES, MAX_LIVE_ROOTS, createLiveLane, normalizeRoots, rootsKey, claudeSubagentsDir, discoveryDirKey, LIVE_PROVIDERS };
