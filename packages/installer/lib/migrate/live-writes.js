'use strict';

// The paths a RUNNING install writes while a live rehearsal reads its home. A live rehearsal's
// `go` is always false when its
// source changed; this list is what lets a reader tell "only the running services wrote" (each class
// below, with the code that writes it while the service runs) from "something else changed" (which
// keeps failing). The switch itself runs on a QUIESCED source, where `go` must be true and nothing may
// have changed at all (checkReceipt's `switchReady`).
//
// Every pattern is anchored to the source root (relative paths, POSIX separators) and names exactly
// one writer; there is no catch-all for `data/*.json`. A class is added only with its code site.

const { LEGACY } = require('../brand');

// Names the LEGACY install writes with its own brand in them come from brand.js's export-kept block: the
// export renames every brand literal in this file, and a literal here would look for the NEW brand's
// names inside the OLD home. With no brand data file (a public tree) there is no legacy name, and a
// null must not reach `String(...)` as the literal `null` or `.replace` — each falls back to '' so the
// pattern below matches nothing instead of throwing at module load.
const esc = (text) => (text == null ? '' : String(text)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const STATE_ID = esc(LEGACY.stateDirId); // the legacy state id, as in its pid / lock / shutdown file names
const BRAIN_PKG = esc((LEGACY.brainDbFile || '').replace(/-brain\.db$/, '')); // the brain package's dashed name

const LIVE_WRITE_CLASSES = Object.freeze([
  // Never a file under a `backups/` dir: a backup appearing while the services run is not an ordinary
  // live write. The one exception is the narrow `pre-upgrade-backup` class below (its writer is named).
  { id: 'sqlite', re: /^(?!(?:.*\/)?backups\/)(?:.*\/)?[^/]+\.(?:db|sqlite3?)(?:-wal|-journal)?$/, site: 'the CTM databases (packages/ctm/db/init/01.js) and the brain (packages/agent/brain.js) with their -wal/-journal, written on every request' },
  { id: 'sqlite-write-lock', re: /^(?:.*\/)?[^/]+\.db\.write-lock$/, site: 'packages/shared/sqlite-write-lock (installed by packages/ctm/db/init/01.js:147)' },
  { id: 'logs', re: /^(?:data\/)?logs\//, site: 'service logs (CTM and Memda log dirs)' },
  { id: 'context-budget', re: /^context-budget\/[^/]+\.json$/, site: 'packages/ctm/lib/context-budget-record.js:22' },
  { id: 'native-lead-settings', re: /^data\/native-lead-settings\//, site: 'a fresh launch dir per native-lead launch, packages/ctm/lib/native-lead-settings.js (via lib/launch-plan-worker.js:45); classed skip, never migrated' },
  { id: 'microsoft-dev-tunnel', re: /^data\/microsoft-dev-tunnel\//, site: 'packages/ctm/server/init/06.js:241 (egress ledger), lib/microsoft-dev-tunnel-setup.js:103' },
  { id: 'agent-cli-cache', re: /^data\/agent-cli-cache\.json$/, site: 'packages/ctm/lib/agent-cli-cache.js:282' },
  { id: 'db-census-violations', re: /^data\/db-census-violations\.json$/, site: 'packages/ctm/lib/main-db-census.js:55' },
  { id: 'hub-bridge-audit', re: /^data\/hub-bridge-audit\.jsonl$/, site: 'packages/ctm/lib/hub-bridge-access.js:49' },
  { id: 'hub-link-events', re: /^data\/hub-link-events\.jsonl(?:\.1)?$/, site: 'packages/ctm/lib/hub-bridge-box.js:55 (rotated to .1 at lib/hub-bridge-link-events.js:204-207)' },
  // Found by a live rehearsal: these paths had no declared writer.
  { id: 'scrollback', re: /^data\/scrollback\//, site: 'terminal snapshots, packages/ctm/lib/scrollback-snapshot-store.js:39 (and lib/session-host-manager.js:90)' },
  { id: 'scrollback-archive', re: /^data\/scrollback-archive\//, site: 'packages/ctm/lib/scrollback-archive-store.js:40' },
  { id: 'painted-rows', re: /^data\/painted-rows\//, site: 'the session host painted-row recorder, packages/ctm/lib/painted-row-store.js:46' },
  { id: 'native-lead-tls', re: /^data\/native-lead-tls\//, site: 'a TLS dir per native-lead launch, packages/ctm/lib/native-lead-tls.js:189' },
  { id: 'fleet-update', re: /^data\/fleet\/(?:state\.json|apply\.lock|apply-[^/]+\.log)$/, site: 'the fleet update state machine, lock and per-revision apply log, packages/ctm/lib/fleet-update.js:452,455,597' },
  { id: 'worker-reports', re: /^data\/worker-reports\/[^/]+$/, site: 'delegated worker reports, packages/ctm/lib/session-create/worker-ledger.js:119' },
  { id: 'worker-watch', re: /^data\/worker-watch\//, site: 'packages/ctm/lib/session-create/worker-watch.js:51' },
  { id: 'session-hosts', re: /^data\/session-hosts\//, site: 'the session host registry, packages/ctm/lib/host-registry.js:52' },
  { id: 'worker-request-budgets', re: /^data\/worker-request-budgets\//, site: 'packages/ctm/lib/model-proxy/request-budget-store.js:204' },
  { id: 'status-background', re: /^data\/status-background\/[^/]+\.json$/, site: 'packages/ctm/lib/status-background-store.js:13 (dir from server/init/07.js:259)' },
  { id: 'reach-audit', re: /^data\/reach\/audit\.jsonl(?:\.1)?$/, site: 'packages/ctm/lib/api/reach.js:745' },
  // The brain service's own data dir: `data/` by default, `live-data/` on a home whose unit points there.
  { id: 'perf-incidents', re: /^(?:data|live-data)\/perf-incidents(?:\/|$)/, site: 'packages/agent/lib/incident-log.js:14' },
  { id: 'recovery-log', re: /^(?:data|live-data)\/recovery\.log(?:\.1)?$/, site: 'packages/agent/lib/recovery-logger.js:59' },
  { id: 'brain-write-audit', re: /^(?:data|live-data)\/brain-wal\.jsonl$/, site: 'packages/agent/db/write-audit.js:20' },
  { id: 'config-cache', re: /^config-cache\.json$/, site: 'packages/ctm/lib/server-config.js:87' },
  { id: 'brain-heartbeat', re: /^run\/[^/]*heartbeat-[^/]+$/, site: 'the brain service heartbeat, packages/ctm/lib/memda-supervisor.js:676, packages/agent/lib/process-liveness.js:29' },
  // Found by a live rehearsal: these paths had no declared writer.
  // A directory entry counts as changed only when it appears, disappears or changes mode (rehearse.js
  // treeEntries), so each store's class covers the store dir itself as well as what is under it.
  { id: 'agent-bundles', re: /^data\/agent-bundles(?:\/|$)/, site: 'the agent bundle store: blobs, trees, sessions and hub bundles written at each agent spawn, packages/ctm/lib/agent-bundle/store.js:77,281,395' },
  { id: 'ctm-plugin', re: /^data\/ctm-plugin(?:\/|$)/, site: 'the version-matched CTM skills plugin trees and marketplaces materialised at boot, packages/ctm/lib/ctm-plugin.js:95,171,210,463' },
  { id: 'cpu-profiles', re: /^(?:data|live-data)\/cpu-profiles(?:\/|$)/, site: 'the brain service rotating CPU profiler (writes and prunes), packages/agent/lib/rotating-cpu-profiler.js:13,99' },
  { id: 'media-journal', re: /^data\/media-journal(?:\/|$)/, site: 'the media store write-ahead journal (written then drained), packages/ctm/lib/media-journal.js:23,28 via lib/media-store.js:131' },
  { id: 'media-images', re: /^data\/(?:images|terminal-drafts)(?:\/|$)/, site: 'uploaded images and terminal draft images, packages/ctm/lib/media-store.js:65,79,96,102 (dirs at :128,129)' },
  { id: 'session-images', re: /^data\/session-images(?:\/|$)/, site: 'per-session image manifests, packages/ctm/db/parts/10-classify-domain.js:636,745 (dir db/init/01.js:220)' },
  { id: 'transcript-archive-cache', re: /^data\/transcript-archive-cache(?:\/|$)/, site: 'the bounded transcript frame cache (written and evicted), packages/ctm/lib/transcript-archive-cache.js:20,495,540' },
  { id: 'session-analysis-inventory', re: /^data\/session-analysis-inventory(?:\/|$)/, site: 'packages/ctm/lib/session-analysis-inventory.js:95 (dir server/init/07.js:739)' },
  { id: 'model-proxy-instance', re: /^data\/oauth-proxy\/instance\.json$/, site: 'the model proxy child publishes it after listen and removes it on exit, packages/ctm/lib/model-proxy/proxy-instance-record.js:43,64' },
  { id: 'agent-auto-update', re: /^data\/agent-auto-update\.json$/, site: 'packages/ctm/lib/agent-auto-update-runtime.js:17' },
  { id: 'agent-version-cache', re: /^data\/agent-version-cache\.json$/, site: 'packages/ctm/server/init/04.js:391,507' },
  { id: 'claude-desktop-index', re: /^data\/claude-desktop-index\.json$/, site: 'packages/ctm/server/init/03.js:108' },
  { id: 'recent-sessions-cache', re: /^data\/recent-sessions-cache\.json$/, site: 'packages/ctm/server/parts/17-schedule-recent.js:13' },
  { id: 'prompt-index-cache', re: /^data\/prompt-index-cache\.json$/, site: 'packages/ctm/server/parts/21-api-session-2.js:702' },
  { id: 'gws-routing-map', re: /^data\/(?:gws-account-map\.json|gws-setup-path)$/, site: 'the Google Workspace skill rebuilds its routing map lazily, packages/agent/skills/_bundled/gws-workspace/setup.js:1685,1687 (paths packages/shared/gws-paths.js:37,38)' },
  { id: 'relay-ingress-socket', re: /^data\/relay\/ingress\.sock$/, site: 'the relay plugin ingress socket, cleared and re-created at each boot, packages/ctm/lib/plugin-ingress.js:108,160,191' },
  { id: 'brain-pid', re: new RegExp(`^data/${STATE_ID}\\.pid$`), site: 'the brain service pid file, packages/ctm/lib/memda-supervisor.js:507' },
  { id: 'history-migration-lock', re: new RegExp(`^data/[^/]+\\.db\\.${STATE_ID}-history-v2\\.lock$`), site: 'packages/ctm/lib/memda-history-migration-lock.js:18' },
  { id: 'brain-shutdown-reason', re: new RegExp(`^(?:data|live-data)/${STATE_ID}-shutdown-reason\\.json$`), site: 'packages/agent/lib/shutdown-reason.js:24,34' },
  { id: 'brain-deps-doctor', re: new RegExp(`^(?:data|live-data)/deps-doctor-${BRAIN_PKG}\\.json$`), site: 'the brain service boot preflight report, packages/agent/lib/boot-preflight.js:105' },
  // Re-classified later: the writer is now
  // named. Any CTM database open that takes the pre-v18 ladder backs the database up into the data dir's
  // backups/ as <name>-pre-v<N>-<stamp>.db and prunes that series to the newest 2. A build carrying that
  // fix stops it for brand-new databases; trees without it still write and prune. That file name only:
  // every other entry under backups/ stays unexplained.
  { id: 'pre-upgrade-backup', re: /^data\/backups\/[^/]+-pre-v\d+-\d{14}\.db$/, site: 'packages/shared/db-migration-runner.js backupFileName/pruneBackups (:161,:167), called from packages/ctm/db/parts/05-migrate-to.js on a CTM database open that takes the pre-v18 ladder' },
  // Found by a soak copy: these paths had no declared writer.
  // Not classes: the -wal/-shm the COPY itself created beside cleanly closed WAL databases (the
  // usage journals and one daily brain backup); backup.js snapshotSourceDatabase now reads those with
  // immutable=1. The usage-journal -shm class below is the services' own open of a journal, not that.
  { id: 'usage-journal-shm', re: /^(?:data|live-data)\/usage-journals\/usage-\d+-[A-Za-z0-9._-]+\.sqlite-shm$/, site: 'the WAL index beside a usage journal the brain service opens: its own journal, packages/agent/llm/usage-delivery.js:81, and orphan recovery, which opens other journals read-only then read-write (:129,:147) and deletes a drained or garbage journal (main file, then its -wal/-shm; removeJournalFiles :61, called at :141,:159 -- the main file and -wal are the `sqlite` class)' },
  { id: 'transcript-archive', re: /^data\/transcript-archive\/(?:claude|codex)\/[0-9a-f]{2}(?:\/[0-9a-f]{64}(?:\.[0-9a-f]{12})?\.zst)?$/, site: 'the content-addressed transcript archive (shard dir, then the .zst linked into place), packages/ctm/lib/transcript-archiver.js:321,323,325,338' },
  { id: 'live-data-shield', re: /^bin\/live-data-shield\/(?:live-data-shield\.cjs|live-data-guard\.js|linked-worktree\.js|brand\.js)$/, site: 'the primary CTM boot installs the shared preload when the shipped file differs, packages/ctm/lib/live-data-boot.js:43,106,107 (called from server/init/14.js:557)' },
  { id: 'reach-grants', re: /^data\/reach\/grants\.json$/, site: 'the reach grant store (atomic write on mint, use and revoke), packages/ctm/lib/reach-grants.js:48,166' },
  { id: 'model-proxy-log', re: /^data\/oauth-proxy\/oauth-proxy\.log$/, site: 'the model proxy child appends its output, packages/ctm/lib/model-proxy/proxy-instance-record.js:51,260' },
  { id: 'native-subagent-clears', re: /^data\/native-subagent-clears\/[^/]+\.json$/, site: 'packages/ctm/lib/status-background-store.js:34,35 (store dir from server/init/13.js:1294)' },
  // Found by a live SYNC of the legacy home: some changed names under a
  // LIVE source that no class explained. Every one is a write by a running service while the read-only
  // sync reads the home (the migrator writes nothing under `--from`). A directory entry is signed by its
  // mode alone (rehearse.js treeEntries), so each store class covers the store DIR itself as well as what
  // is under it. Several of these are already declared SKIP (or copy) classes in file-classes.json -- the
  // `site` says which, and none of them may contradict it.
  { id: 'data-dir', re: /^data$/, site: 'the CTM data dir entry itself: a running service that creates or removes a child dir re-modes it while the read-only sync runs (the contents carry their own classes)' },
  { id: 'home-locks', re: /^locks(?:\/|$)/, site: 'the shared client-config lock dir, created and chmod-ed 0700 at each boot, packages/agent/lib/client-config-lock/parts/02-errno.js:255; classed skip (file-classes.json home.locks), never migrated' },
  { id: 'sqlite-tmp', re: /^data\/\.sqlite-tmp(?:\/|$)/, site: 'SQLite\'s own temp dir for the services\' transactions, created and chmod-ed 0700 by packages/shared/sqlite-tmpdir.js:23,42; classed skip (file-classes.json data[".sqlite-tmp"])' },
  { id: 'chrome-door-tokens', re: /^data\/chrome-door\/tokens(?:\/|$)/, site: 'per-session chrome-door capability tokens written at spawn, packages/ctm/lib/chrome-door/tokens.js:33,77; classed skip (file-classes.json data["chrome-door"])' },
  { id: 'sqlite-shm', re: /^(?!(?:.*\/)?backups\/)(?:.*\/)?[^/]+\.db-shm$/, site: 'the WAL shared-memory index beside a database a running service holds open (any WAL reader or writer updates it); the database file itself is the `sqlite` class' },
  { id: 'machine-pool', re: /^data\/machine-pool\.json$/, site: 'the machine pool store (atomic 0600 write), packages/ctm/lib/machine-pool.js:66; classed copy (file-classes.json)' },
  { id: 'managed-browser', re: /^data\/managed-browser(?:\/|$)/, site: 'the managed-browser profile trees and their migration markers, packages/ctm/lib/managed-browser-profile-migration.js:140,141, lib/browser-session-broker.js:82; classed copy (file-classes.json)' },
  { id: 'peer-origin-proofs', re: /^data\/peer-origin-proofs\.json$/, site: 'the peer origin proof store, packages/ctm/lib/peer-path-boot.js:36; classed skip (file-classes.json)' },
  { id: 'relay-client', re: /^data\/relay\/client(?:\/|$)/, site: 'the relay box client\'s state and tunnel files, packages/ctm/lib/phone-origin-follow.js:219,562,563; classed copy (file-classes.json data["relay"])' },
  { id: 'remote-catalog-last-good', re: /^data\/remote-catalog-last-good\.json$/, site: 'the remote machine catalog\'s last-good snapshot, packages/ctm/lib/remote-machine-catalog/init/01.js:8; classed skip (file-classes.json)' },
  { id: 'session-close-journal', re: /^data\/session-close-journal\.jsonl$/, site: 'the session close journal (a line per kill), packages/ctm/lib/session-close-journal.js:33, server/parts/39-handle-kill.js:334; classed skip (file-classes.json)' },
  { id: 'session-inbox', re: /^data\/session-inbox(?:\/|$)/, site: 'the per-session inbox queue (<id>.jsonl) plus its <id>.lock and <id>.offset, packages/ctm/lib/session-inbox-watch.js:38,63,70,74; classed skip (file-classes.json data["session-inbox"])' },
  { id: 'transcript-archive-incoming', re: /^data\/transcript-archive\/\.incoming(?:\/|$)/, site: 'the transcript archiver\'s temp dir for its content-addressed writes, packages/ctm/lib/transcript-archiver.js:15; the archive tree itself is `transcript-archive`' },
  // The file-class census added these four names to file-classes.json; the live-writer list did
  // not declare them, so a read-only sync over a LIVE home reported them as changes no declared writer
  // explains. Each is written by a running service while the sync reads the home -- the `site` names it and
  // the file-classes.json row the name is classed by. None of them touches `data/oauth-proxy/instance.json`
  // or `oauth-proxy.log`, which keep their own classes above.
  { id: 'eval', re: /^data\/eval(?:\/|$)/, site: 'the frozen memory-recall eval sets (`<dataDir>/eval/memory-recall-set/<set_id>/`, dirs 0700 files 0600), packages/agent/bin/memory-retrieval-freeze.js (assembly packages/agent/eval/memory-replay/freeze.js:84,202; thin reader packages/agent/eval/memory-replay/corpus.js:8); classed copy (file-classes.json data.eval)' },
  { id: 'host-suspend-events', re: /^data\/host-suspend-events\.jsonl$/, site: 'the host suspend/resume event ledger (one row per detected resume, newest 2000 kept), packages/ctm/lib/host-suspend-watch.js:43 (SUSPEND_EVENTS_FILE, appended at :255); classed skip (file-classes.json)' },
  { id: 'oauth-proxy', re: /^data\/oauth-proxy(?:\/|$)/, site: 'the model proxy child\'s dir beside instance.json and oauth-proxy.log above: admin-secret, last-exit.json and the rotated log, packages/ctm/lib/model-proxy/proxy-instance-record.js:38,47,56 and lib/model-proxy/stream-accounting.js:147; classed copy (file-classes.json data["oauth-proxy"], whose instance.json is the one skip pattern)' },
  { id: 'owner-ask-ledger', re: /^data\/owner-ask-ledger\.jsonl$/, site: 'the owner-ask ledger (one JSONL line per raise and terminal transition; one-generation rotation at 4 MiB), packages/ctm/lib/owner-ask-ledger.js:29 (LEDGER_FILE, appended at :135); classed copy (file-classes.json)' },
  // Found by a migrator census refusal: three data-dir entries no
  // class explained. Each is a running service's write while the read-only sync reads the home, and the
  // `site` names the writer and the file-classes.json row the name is classed by.
  { id: 'coding-turn-results', re: /^data\/coding-turn-results(?:\/|$)/, site: 'the coding turn-result journal (one <sha256>.json per coding run, re-read on every put/getSerialized), packages/agent/coding/turn-result-store.js:14,47,83,214; classed copy (file-classes.json)' },
  { id: 'hub-jobs', re: /^data\/hub-jobs(?:\/|$)/, site: 'the hub long-job store (<jobId>/{meta.json,status.json,log}) behind the job.* ops: the detached runner writes it and the store prunes a terminal dir after 24 h, packages/ctm/lib/hub-bridge-job-op.js:62,323,390; classed skip (file-classes.json)' },
  { id: 'owner-ask-decision-outbox', re: /^data\/owner-ask-decision-outbox\.json$/, site: 'the owner-ask decision outbox (atomic 0600 write, hydrated once at boot), packages/ctm/lib/owner-ask-decision-outbox.js:118,148; classed copy (file-classes.json)' },
]);

// The class of one changed path (relative to the source root), or null when no declared writer explains it.
function liveWriteClass(rel) {
  const p = String(rel).split('\\').join('/');
  for (const cls of LIVE_WRITE_CLASSES) if (cls.re.test(p)) return cls.id;
  return null;
}

// A -wal/-shm that did not exist before the run, beside a database whose main file did not change, is
// what a READER leaves (SQLite creates both even on a read-only open of a cleanly closed WAL database),
// never a live write: a soak copy created such pairs and the sqlite class
// explained the -wal half. Such a path stays unexplained whatever class its name matches.
const SIDECAR_RE = /-(?:wal|shm)$/;
function isSidecarBesideUnchangedDb(rel, created, changedSet) {
  return Boolean(created) && created.has(rel) && SIDECAR_RE.test(rel) && !changedSet.has(rel.slice(0, -4));
}

// The class a DIRECTORY entry gets when no class names it but its changed contents explain it.
const DIR_OF_EXPLAINED = 'dir-of-explained-writes';

/**
 * The class of every changed path, null for each one no declared writer explains.
 *
 * A directory entry no class names counts as explained ONLY when at least one changed path lies under
 * it and every changed path under it is explained. Dropping directories instead
 * would also drop a directory whose mode changed, or an empty one that appeared or went, with nothing
 * under it to account for it; under this rule such a directory stays unexplained. A file is never
 * explained by this rule, and an unexplained file keeps every directory above it unexplained.
 *
 * @param {string[]} changed relative paths (POSIX separators)
 * @param {{ dirs?: Set<string>, created?: Set<string> }} [options] `dirs`: the paths that are directories
 *   on both sides of the change (rehearse.js knows them from its tree signatures). Without it, a path is
 *   treated as a directory when a changed path lies under it -- the only shape a file cannot have.
 *   `created`: the files absent before the run and present after it; a created -wal/-shm beside an
 *   unchanged database is never explained (isSidecarBesideUnchangedDb).
 * @returns {Map<string, string|null>}
 */
function classifyLiveWrites(changed, { dirs = null, created = null } = {}) {
  const list = (changed || []).map((rel) => String(rel).split('\\').join('/'));
  const set = new Set(list);
  const classes = new Map(list.map((rel) => [rel, isSidecarBesideUnchangedDb(rel, created, set) ? null : liveWriteClass(rel)]));
  // Per changed ancestor: how many changed paths lie under it, and whether all of them are explained.
  // Deepest first, so a nested directory is settled before the directories above it read it.
  const under = new Map();
  const depth = (rel) => rel.split('/').length;
  for (const rel of [...list].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0))) {
    if (classes.get(rel) === null && under.has(rel) && (!dirs || dirs.has(rel))) {
      const u = under.get(rel);
      if (u.count > 0 && u.allExplained) classes.set(rel, DIR_OF_EXPLAINED);
    }
    const explained = classes.get(rel) !== null;
    for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) {
      const parent = rel.slice(0, i);
      if (!set.has(parent)) continue;
      const u = under.get(parent) || { count: 0, allExplained: true };
      u.count += 1;
      u.allExplained = u.allExplained && explained;
      under.set(parent, u);
    }
  }
  return classes;
}

/**
 * Summarize every changed source path, uncapped: the total, a count per class, and the paths no
 * declared writer explains (first `cap` of them, plus their count).
 *
 * @param {string[]} changed relative paths
 * @param {number} [cap]
 * @param {{ dirs?: Set<string>, created?: Set<string> }} [options] see classifyLiveWrites
 * @returns {{ total: number, byClass: Object<string, number>, unexplained: number, unexplainedNames: string[],
 *   liveWritesOnly: boolean, created: number, createdNames: string[], createdSidecars: number }}
 *   `created` counts the changed files that did not exist before the run (its own count);
 *   `createdSidecars` how many of them are a -wal/-shm beside a database that did not change.
 */
function summarizeLiveWrites(changed, cap = 50, options = {}) {
  const byClass = {};
  const unexplained = [];
  const createdSet = options.created || null;
  const created = [];
  let createdSidecars = 0;
  const changedSet = new Set((changed || []).map((rel) => String(rel).split('\\').join('/')));
  for (const [rel, cls] of classifyLiveWrites(changed, options)) {
    if (cls) byClass[cls] = (byClass[cls] || 0) + 1;
    else unexplained.push(rel);
    if (createdSet && createdSet.has(rel)) {
      created.push(rel);
      if (isSidecarBesideUnchangedDb(rel, createdSet, changedSet)) createdSidecars += 1;
    }
  }
  const total = (changed || []).length;
  return {
    total, byClass, unexplained: unexplained.length, unexplainedNames: unexplained.slice(0, cap), liveWritesOnly: total > 0 && unexplained.length === 0,
    created: created.length, createdNames: created.slice(0, cap), createdSidecars,
  };
}

module.exports = { LIVE_WRITE_CLASSES, DIR_OF_EXPLAINED, liveWriteClass, classifyLiveWrites, summarizeLiveWrites, isSidecarBesideUnchangedDb };
