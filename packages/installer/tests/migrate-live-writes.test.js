'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The live-write classes: a LIVE rehearsal's go is
// false whenever the source changed; `liveWritesOnly` is true only when a declared writer explains every
// changed path, and a quiesced switch needs `switchReady` (go AND nothing changed). Paths are the SHAPES
// a live run's services produced, with synthetic names. SYNTHETIC only, under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LIVE_WRITE_CLASSES, DIR_OF_EXPLAINED, liveWriteClass, classifyLiveWrites, summarizeLiveWrites } = require('../lib/migrate/live-writes');
const { changedDirs, createdEntries, treeEntries, changedEntries } = require('../lib/migrate/rehearse');
const { LEGACY } = require('../lib/brand');
const { checkReceipt } = require('../lib/migrate/receipt');
const { runMigrate } = require('../lib/migrate');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { tmpDir } = require('./helpers');

test('each declared class matches the shapes a running install writes, and only those', () => {
  const shapes = {
    'data/core.db': 'sqlite',
    'data/core.db-wal': 'sqlite',
    'live-data/example-brain.db-journal': 'sqlite',
    'data/core.db.write-lock': 'sqlite-write-lock',
    'logs/example.log': 'logs',
    'context-budget/0123abcd.core.json': 'context-budget',
    'data/native-lead-settings/abc/1/launch-x/client-key.pem': 'native-lead-settings',
    'data/native-lead-settings/abc/1/launch-x/settings.json': 'native-lead-settings',
    'data/microsoft-dev-tunnel/egress-ledger.json': 'microsoft-dev-tunnel',
    'data/agent-cli-cache.json': 'agent-cli-cache',
    'data/db-census-violations.json': 'db-census-violations',
    'data/hub-bridge-audit.jsonl': 'hub-bridge-audit',
    'data/hub-link-events.jsonl': 'hub-link-events',
    'data/hub-link-events.jsonl.1': 'hub-link-events',
    // A store that appeared during the run.
    'data/scrollback/0123abcd.snap': 'scrollback',
    'data/scrollback-archive/0123abcd/part-1.bin': 'scrollback-archive',
    'data/painted-rows/0123abcd.jsonl': 'painted-rows',
    'data/native-lead-tls/0123abcd': 'native-lead-tls',
    'data/fleet/state.json': 'fleet-update',
    'data/fleet/apply.lock': 'fleet-update',
    'data/fleet/apply-0123abcd.log': 'fleet-update',
    'data/worker-reports/0123abcd.md': 'worker-reports',
    'data/worker-watch/0123abcd.armed': 'worker-watch',
    'data/session-hosts/example.json': 'session-hosts',
    'data/worker-request-budgets/example.json': 'worker-request-budgets',
    'data/status-background/0123abcd.json': 'status-background',
    'data/reach/audit.jsonl': 'reach-audit',
    'data/reach/audit.jsonl.1': 'reach-audit',
    'live-data/perf-incidents': 'perf-incidents',
    'live-data/perf-incidents/example.json': 'perf-incidents',
    'data/recovery.log': 'recovery-log',
    'live-data/recovery.log.1': 'recovery-log',
    'live-data/brain-wal.jsonl': 'brain-write-audit',
    'config-cache.json': 'config-cache',
    'run/example-heartbeat-dev-1234': 'brain-heartbeat',
    // A store's own dir counts too: a dir entry changes only when it appears or goes.
    'data/agent-bundles': 'agent-bundles',
    'data/agent-bundles/blobs/0a/0a12': 'agent-bundles',
    'data/agent-bundles/sessions/example.json': 'agent-bundles',
    'data/ctm-plugin/trees/example/plugin.json': 'ctm-plugin',
    'live-data/cpu-profiles/example.cpuprofile': 'cpu-profiles',
    'data/media-journal/example.json': 'media-journal',
    'data/images/example.png': 'media-images',
    'data/terminal-drafts/example/1.png': 'media-images',
    'data/session-images/example/manifest.json': 'session-images',
    'data/transcript-archive-cache/example.bin': 'transcript-archive-cache',
    'data/session-analysis-inventory/session-analysis-inventory-example.json': 'session-analysis-inventory',
    'data/oauth-proxy/instance.json': 'model-proxy-instance',
    'data/agent-auto-update.json': 'agent-auto-update',
    'data/agent-version-cache.json': 'agent-version-cache',
    'data/claude-desktop-index.json': 'claude-desktop-index',
    'data/recent-sessions-cache.json': 'recent-sessions-cache',
    'data/prompt-index-cache.json': 'prompt-index-cache',
    'data/gws-account-map.json': 'gws-routing-map',
    'data/gws-setup-path': 'gws-routing-map',
    'data/relay/ingress.sock': 'relay-ingress-socket',
    // The pre-v18 ladder's backup series (written and pruned), that name only.
    'data/backups/ctm-pre-v17-20260101000000.db': 'pre-upgrade-backup',
    'data/backups/example-pre-v3-20260101000000.db': 'pre-upgrade-backup',
    // A soak copy of the live home.
    'live-data/usage-journals/usage-1234-0123abcd-0000-4000-8000-000000000001.sqlite-shm': 'usage-journal-shm',
    'data/usage-journals/usage-1-example.sqlite-shm': 'usage-journal-shm',
    'live-data/usage-journals/usage-1234-example.sqlite': 'sqlite',
    'live-data/usage-journals/usage-1234-example.sqlite-wal': 'sqlite',
    [`data/transcript-archive/codex/0a/${'0a'.repeat(32)}.zst`]: 'transcript-archive',
    [`data/transcript-archive/claude/ff/${'f'.repeat(64)}.${'1'.repeat(12)}.zst`]: 'transcript-archive',
    'data/transcript-archive/codex/0a': 'transcript-archive',
    'bin/live-data-shield/brand.js': 'live-data-shield',
    'bin/live-data-shield/live-data-guard.js': 'live-data-shield',
    'bin/live-data-shield/live-data-shield.cjs': 'live-data-shield',
    'data/reach/grants.json': 'reach-grants',
    'data/oauth-proxy/oauth-proxy.log': 'model-proxy-log',
    'data/native-subagent-clears/0123abcd-0000-4000-8000-000000000001.json': 'native-subagent-clears',
    // The legacy install's own brand is in these names: built from brand.js, as the class is.
    [`data/${LEGACY.stateDirId}.pid`]: 'brain-pid',
    [`data/task-manager.db.${LEGACY.stateDirId}-history-v2.lock`]: 'history-migration-lock',
    [`live-data/${LEGACY.stateDirId}-shutdown-reason.json`]: 'brain-shutdown-reason',
    [`live-data/deps-doctor-${LEGACY.brainDbFile.replace(/-brain\.db$/, '')}.json`]: 'brain-deps-doctor',
    // A live sync over the live legacy home: the shapes a read-only `--sync` there
    // saw change with no declared writer. A store's own dir carries its class (a dir entry changes only
    // when it appears, goes or is re-moded -- rehearse.js treeEntries).
    data: 'data-dir',
    locks: 'home-locks',
    'locks/example.lock': 'home-locks',
    'data/.sqlite-tmp': 'sqlite-tmp',
    'data/.sqlite-tmp/etilqs_0123abcd': 'sqlite-tmp',
    'data/chrome-door/tokens': 'chrome-door-tokens',
    'data/chrome-door/tokens/0123abcd-0000-4000-8000-000000000001': 'chrome-door-tokens',
    'data/core.db-shm': 'sqlite-shm',
    'data/task-manager.db-shm': 'sqlite-shm',
    'data/telemetry.db-shm': 'sqlite-shm',
    'data/usage.db-shm': 'sqlite-shm',
    'live-data/memda-brain.db-shm': 'sqlite-shm',
    'live-data/plugins/voice/voice.db-shm': 'sqlite-shm',
    'data/machine-pool.json': 'machine-pool',
    'data/managed-browser': 'managed-browser',
    'data/managed-browser/profiles/v2/0123abcd/Preferences': 'managed-browser',
    'data/peer-origin-proofs.json': 'peer-origin-proofs',
    'data/relay/client': 'relay-client',
    'data/relay/client/state.json': 'relay-client',
    'data/relay/client/tunnel.json': 'relay-client',
    'data/remote-catalog-last-good.json': 'remote-catalog-last-good',
    'data/session-close-journal.jsonl': 'session-close-journal',
    'data/session-inbox': 'session-inbox',
    'data/session-inbox/0123abcd-0000-4000-8000-000000000001.lock': 'session-inbox',
    'data/session-inbox/0123abcd-0000-4000-8000-000000000001.jsonl': 'session-inbox',
    'data/session-inbox/0123abcd-0000-4000-8000-000000000001.offset': 'session-inbox',
    'data/transcript-archive/.incoming': 'transcript-archive-incoming',
    'data/transcript-archive/.incoming/0123abcd': 'transcript-archive-incoming',
    // File-class census, four live-writer classes, each the same name file-classes.json classes.
    // A store's own dir carries its class (a dir entry changes only when it appears, goes or is re-moded).
    'data/eval': 'eval',
    'data/eval/memory-recall-set': 'eval',
    'data/eval/memory-recall-set/set-1/manifest.json': 'eval',
    'data/host-suspend-events.jsonl': 'host-suspend-events',
    'data/oauth-proxy': 'oauth-proxy',
    'data/oauth-proxy/admin-secret': 'oauth-proxy',
    'data/oauth-proxy/last-exit.json': 'oauth-proxy',
    'data/oauth-proxy/oauth-proxy.log.1': 'oauth-proxy',
    'data/oauth-proxy/other.json': 'oauth-proxy',
    'data/owner-ask-ledger.jsonl': 'owner-ask-ledger',
    // The migrator census refusal on a former hub home: three data-dir writers no class
    // named. A store's own dir carries its class (a dir entry changes only when it appears, goes or is
    // re-moded -- rehearse.js treeEntries).
    'data/coding-turn-results': 'coding-turn-results',
    'data/coding-turn-results/0123abcd.json': 'coding-turn-results',
    'data/hub-jobs': 'hub-jobs',
    'data/hub-jobs/0123456789abcdef/status.json': 'hub-jobs',
    'data/hub-jobs/0123456789abcdef/log': 'hub-jobs',
    'data/owner-ask-decision-outbox.json': 'owner-ask-decision-outbox',
  };
  for (const [rel, id] of Object.entries(shapes)) assert.equal(liveWriteClass(rel), id, rel);
  for (const rel of ['data/config.json', 'data/other-events.jsonl', 'secrets/example', 'data/core.db.bak', 'context-budget/nested/x.json', 'data/native-lead-settings-other/x', 'live-data/backups/example.db-journal',
    'data/fleet/other.json', 'data/worker-reports/nested/x.md', 'data/status-background/x.txt', 'run/other', 'data/config-cache.json', 'data/scrollback-other/x',
    'data/backups/ctm-pre-v17-20260101000000.db-wal', 'data/backups/ctm-pre-v17-2026.db', 'data/backups/ctm-pre-v17-20260101000000.db.tmp', 'data/backups/example.db',
    'data/backups/nested/ctm-pre-v17-20260101000000.db', 'live-data/backups/ctm-pre-v17-20260101000000.db', 'data/backups', 'data/agent-bundles-old/x', 'data/imagesx/y', `data/${LEGACY.stateDirId}.pid.bak`, 'data/gws-account-map.json.tmp', 'live-data/deps-doctor-other.json',
    // The soak copy's own sidecars are never a live write: a backup's -wal/-shm, and -shm off the journal shape.
    'live-data/backups/example-brain-2026-01-01T00-00-00.000Z-daily.db-shm', 'live-data/backups/example-brain-2026-01-01T00-00-00.000Z-daily.db-wal',
    'live-data/usage-journals/other.sqlite-shm', 'live-data/usage-journals/nested/usage-1-x.sqlite-shm',
    'data/transcript-archive/codex/0a/notes.txt', 'data/transcript-archive/other/0a', 'data/transcript-archive/codex/incoming/x.zst.tmp-1-2-3', 'data/transcript-archive',
    'bin/live-data-shield/other.js', 'bin/other/brand.js', 'data/reach/grants.json.tmp', 'data/native-subagent-clears/nested/x.json',
    // The census classes stop at their own store: a sibling name, a backup's sidecar and a non-.db -shm stay null.
    'locks-old/example.lock', 'data.lock', 'data/.sqlite-tmp-old/etilqs_0123abcd',
    'data/chrome-door/mount.json', 'data/chrome-door/tokens-old/x', 'data/core.db-shm-old', 'data/core.db-shm.bak',
    'data/backups/example.db-shm', 'live-data/backups/example.db-shm', 'data/nested/backups/example.db-shm',
    'data/machine-pool.json.tmp', 'data/managed-browser-old/x', 'data/peer-origin-proofs.json.tmp',
    'data/relay/state.json', 'data/relay/client-other/x', 'live-data/relay/client/state.json',
    'data/remote-catalog-last-good.json.tmp', 'data/session-close-journal.jsonl.1', 'data/session-inbox-other/x',
    'data/transcript-archive/.incoming-other/x', 'live-data/managed-browser/x',
    'live-data/session-inbox/x.jsonl', 'live-data/transcript-archive/.incoming/x',
    // The added classes stop at their own name too: a prefix sibling is not a child, the host-suspend
    // ledger is trimmed IN PLACE (never rotated, so `.jsonl.1` is written by nobody), and a suffix beyond
    // the declared name stays null.
    'data/eval-other/x', 'data/host-suspend-events.jsonl.1', 'data/oauth-proxy-old/x', 'data/owner-ask-ledger.jsonl.bak',
    // The new classes stop at their own name too: a prefix sibling is not a child, only the one-generation
    // rotation is covered, and a non-rotation suffix beyond the declared name stays null.
    'data/coding-turn-results-other/x', 'data/hub-jobs-other/x', 'data/owner-ask-decision-outbox.json.bak',
    'data/hub-link-events.jsonl.2']) {
    assert.equal(liveWriteClass(rel), null, `${rel} has no declared writer`);
  }
  for (const cls of LIVE_WRITE_CLASSES) assert.ok(cls.site && cls.site.length > 10, `${cls.id} names its writer`);
});

test('the summary is uncapped and says whether only live writers changed the source', () => {
  const many = Array.from({ length: 120 }, (_, i) => `data/native-lead-settings/a/${i}/settings.json`);
  const live = summarizeLiveWrites([...many, 'data/core.db-wal']);
  assert.deepEqual([live.total, live.byClass, live.unexplained, live.liveWritesOnly], [121, { 'native-lead-settings': 120, sqlite: 1 }, 0, true]);
  const mixed = summarizeLiveWrites(['data/core.db', 'data/config.json']);
  assert.deepEqual([mixed.unexplained, mixed.unexplainedNames, mixed.liveWritesOnly], [1, ['data/config.json'], false]);
  assert.equal(summarizeLiveWrites([]).liveWritesOnly, false, 'nothing changed is not "live writes only"');
});

// Directories whose entries changed (logs, live-data, data/backups, ...) were left
// unexplained, because each class matches what is UNDER a store (a trailing slash), never the dir itself.
// A directory is explained only when something changed under it and all of that is explained.
test('a directory is explained only by its changed contents, and only when every one of them is', () => {
  const attempt7 = [
    'logs', 'logs/example.log',
    'live-data', 'live-data/cpu-profiles/example.cpuprofile',
    'data/worker-watch', 'data/worker-watch/0123abcd.armed',
    'data/oauth-proxy', 'data/oauth-proxy/instance.json',
    'data/backups', 'data/backups/ctm-pre-v17-20260101000000.db', 'data/backups/ctm-pre-v17-20260101000100.db', 'data/backups/ctm-pre-v17-20260101000200.db',
    'data/painted-rows', 'data/painted-rows/0123abcd.jsonl',
    'data/relay', 'data/relay/ingress.sock',
    'data/native-lead-settings', 'data/native-lead-settings/abc/1/settings.json',
    'data/fleet', 'data/fleet/state.json',
  ];
  const live = summarizeLiveWrites(attempt7);
  assert.deepEqual([live.unexplained, live.unexplainedNames, live.liveWritesOnly], [0, [], true], JSON.stringify(live));
  assert.equal(live.byClass[DIR_OF_EXPLAINED], 8, 'nine dir entries, one of which (data/oauth-proxy) is now named by its own class');
  assert.equal(live.byClass['oauth-proxy'], 1, 'the proxy dir itself carries the class');
  assert.equal(live.byClass['pre-upgrade-backup'], 3);

  // One unexplained file keeps every changed directory above it unexplained -- and stays unexplained itself.
  // A directory a class DOES name is explained whatever lies under it (declares `data` itself).
  const hidden = summarizeLiveWrites(['data', 'data/backups', 'data/backups/ctm-pre-v17-20260101000000.db', 'data/backups/example-brain.db', 'data/relay', 'data/relay/ingress.sock']);
  assert.deepEqual(hidden.unexplainedNames, ['data/backups', 'data/backups/example-brain.db']);
  assert.equal(hidden.byClass['data-dir'], 1, 'a declared directory class wins over the contents rule');
  assert.equal(hidden.byClass[DIR_OF_EXPLAINED], 1, 'data/relay, whose only changed child is explained');
  // Nested: the file sits two levels below the changed dir, with the middle dir unchanged.
  assert.deepEqual(summarizeLiveWrites(['data/scratch', 'data/scratch/x/y/secret.json', 'data/scratch/x/y/z.log']).unexplainedNames, ['data/scratch', 'data/scratch/x/y/secret.json', 'data/scratch/x/y/z.log']);
  assert.deepEqual(summarizeLiveWrites(['data', 'data/fleet', 'data/fleet/state.json']).unexplained, 0, 'a changed dir under a changed dir');

  // Nothing changed under it (a mode change, an empty dir that appeared or went): never explained.
  assert.deepEqual(summarizeLiveWrites(['data/worker-watch']).unexplainedNames, ['data/worker-watch']);
  assert.deepEqual(summarizeLiveWrites(['data/new-empty', 'data/fleet/state.json']).unexplainedNames, ['data/new-empty']);
  // A name-prefix sibling is not a child.
  assert.deepEqual(summarizeLiveWrites(['data/relay', 'data/relay-other.json']).unexplainedNames, ['data/relay', 'data/relay-other.json']);

  // With the rehearsal's directory set, a path that is not a directory on both sides is never explained
  // by what lies under it (a file that became a directory).
  const classes = classifyLiveWrites(['data/painted-rows', 'data/painted-rows/a.jsonl', 'data/fleet', 'data/fleet/state.json'], { dirs: new Set(['data/fleet']) });
  assert.equal(classes.get('data/fleet'), DIR_OF_EXPLAINED);
  assert.equal(classes.get('data/painted-rows'), null);
  assert.equal(summarizeLiveWrites(['logs', 'logs/a.log'], 50, { dirs: new Set() }).unexplained, 1);
});

// The names a live sync saw change under a LIVE source with no
// declared writer, in the shapes it reported them. Every one is a running service's write while the
// read-only sync reads the home, so the source diff of a live sync reads as "only declared writers moved".
test('every name the live sync saw change is explained by a declared writer', () => {
  const s001 = [
    'data', 'locks', 'data/.sqlite-tmp', 'data/.sqlite-tmp/etilqs_0123abcd',
    'data/chrome-door/tokens', 'data/chrome-door/tokens/0123abcd-0000-4000-8000-000000000001',
    'data/core.db-shm', 'data/task-manager.db-shm', 'data/telemetry.db-shm', 'data/usage.db-shm',
    'live-data/memda-brain.db-shm', 'live-data/plugins/voice/voice.db-shm',
    'data/machine-pool.json', 'data/managed-browser', 'data/peer-origin-proofs.json',
    'data/relay/client', 'data/relay/client/state.json', 'data/remote-catalog-last-good.json',
    'data/session-close-journal.jsonl', 'data/session-inbox',
    'data/session-inbox/0123abcd-0000-4000-8000-000000000001.lock',
    'data/session-inbox/0123abcd-0000-4000-8000-000000000001.jsonl',
    'data/session-inbox/0123abcd-0000-4000-8000-000000000001.offset',
    'data/transcript-archive/.incoming',
  ];
  const live = summarizeLiveWrites(s001);
  assert.deepEqual(live.unexplainedNames, [], JSON.stringify(live.byClass));
  assert.equal(live.liveWritesOnly, true);
  assert.deepEqual(live.byClass, {
    'data-dir': 1, 'home-locks': 1, 'sqlite-tmp': 2, 'chrome-door-tokens': 2, 'sqlite-shm': 6,
    'machine-pool': 1, 'managed-browser': 1, 'peer-origin-proofs': 1, 'relay-client': 2,
    'remote-catalog-last-good': 1, 'session-close-journal': 1, 'session-inbox': 4,
    'transcript-archive-incoming': 1,
  });
});

// The four names the file-class census added (the same sweep whose names file-classes.json now
// classes) had no declared writer, in the shapes a live home writes them: the eval store's dir and files,
// the host-suspend ledger, the proxy child's dir beside its two narrowly-classed files, and the owner-ask
// ledger. As in pass 7, every one is a running service's write while the read-only sync reads the home,
// so the source diff of a live sync reads as "only declared writers moved".
test('the names the file-class census added are explained by declared writers', () => {
  const censusNames = [
    'data/eval', 'data/eval/memory-recall-set', 'data/eval/memory-recall-set/set-1',
    'data/eval/memory-recall-set/set-1/manifest.json',
    'data/host-suspend-events.jsonl',
    'data/oauth-proxy', 'data/oauth-proxy/admin-secret', 'data/oauth-proxy/last-exit.json',
    'data/oauth-proxy/instance.json', 'data/oauth-proxy/oauth-proxy.log', 'data/oauth-proxy/oauth-proxy.log.1',
    'data/owner-ask-ledger.jsonl',
  ];
  const live = summarizeLiveWrites(censusNames);
  assert.deepEqual(live.unexplainedNames, [], JSON.stringify(live.byClass));
  assert.equal(live.liveWritesOnly, true);
  // The proxy dir is one class; its two files with a narrower class above keep it (first match wins).
  assert.deepEqual(live.byClass, {
    eval: 4, 'host-suspend-events': 1, 'oauth-proxy': 4,
    'model-proxy-instance': 1, 'model-proxy-log': 1, 'owner-ask-ledger': 1,
  });
});

test('changedDirs: only entries that are a directory on both sides of the change', () => {
  const dir = 'dir\u0000448';
  const before = new Map([['logs', dir], ['logs/a.log', 'file\u00001\u0000aa'], ['data/swap', 'file\u00001\u0000bb'], ['data/gone', dir], ['data/moded', dir]]);
  const after = new Map([['logs', dir], ['logs/a.log', 'file\u00002\u0000cc'], ['data/swap', dir], ['data/new', dir], ['data/moded', 'dir\u0000488']]);
  const changed = ['data/gone', 'data/moded', 'data/new', 'data/swap', 'logs/a.log'];
  assert.deepEqual([...changedDirs(before, after, changed)].sort(), ['data/gone', 'data/moded', 'data/new']);
});

test('switchReady: a clean rehearsal receipt is switch-ready; a live-writes-only one never is', async (t) => {
  const base = tmpDir(t, 'live-writes-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const f = buildRealShapedHome({ base });
  const scratch = path.join(base, 'scratch');
  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, keep: true, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const file = path.join(scratch, 'receipt.json');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([receipt.sourceChangedTotal, receipt.sourceChangedByClass, receipt.sourceChangedUnexplained, receipt.liveWritesOnly], [0, {}, [], false]);
  assert.equal(checkReceipt({ file }).switchReady, true);

  // The same receipt as a live run would write it: go false, only declared live writers changed things.
  fs.writeFileSync(file, JSON.stringify({ ...receipt, go: false, failed: ['sourceUnchanged'], sourceUnchanged: false, sourceChanged: ['data/core.db-wal'], sourceChangedTotal: 1, sourceChangedByClass: { sqlite: 1 }, liveWritesOnly: true }));
  const live = checkReceipt({ file });
  assert.equal(live.ok, true, 'still a valid receipt for this code');
  assert.equal(live.switchReady, false, 'a live run is evidence, never a switch go');
});

// A -wal/-shm that did not exist before the run, beside a database
// whose main file did not change, is what a READER leaves; no class explains it, and every created file is
// counted on its own.
test('a created -wal/-shm beside an unchanged database is never a live write; created files have their own count', () => {
  const j = 'live-data/usage-journals/usage-1-example.sqlite';
  const k = 'live-data/usage-journals/usage-2-example.sqlite';
  const changed = [`${j}-wal`, `${j}-shm`, k, `${k}-wal`, `${k}-shm`, 'data/core.db-wal', 'data/new-thing.json'];
  const created = new Set([`${j}-wal`, `${j}-shm`, `${k}-wal`, `${k}-shm`, 'data/new-thing.json']);
  const classes = classifyLiveWrites(changed, { created });
  assert.equal(classes.get(`${j}-wal`), null, 'the sqlite class never explains a created -wal beside an unchanged database');
  assert.equal(classes.get(`${j}-shm`), null, 'nor the usage-journal-shm class its -shm');
  assert.equal(classes.get(`${k}-wal`), 'sqlite', 'beside a database that changed, a created -wal is the writer\'s');
  assert.equal(classes.get(`${k}-shm`), 'usage-journal-shm');
  assert.equal(classes.get('data/core.db-wal'), 'sqlite', 'a -wal that existed before and changed is unaffected');
  assert.equal(classifyLiveWrites(changed).get(`${j}-wal`), 'sqlite', 'without the created set the old rule holds (offline lists)');
  const sum = summarizeLiveWrites(changed, 50, { created });
  assert.equal(sum.created, 5);
  assert.equal(sum.createdSidecars, 2);
  assert.deepEqual(sum.createdNames.sort(), [...created].sort());
  assert.equal(sum.unexplained, 3, 'the two reader sidecars and the undeclared new file');
  assert.equal(sum.liveWritesOnly, false);
  const none = summarizeLiveWrites(['data/core.db-wal']);
  assert.equal(none.created, 0);
  assert.equal(none.createdSidecars, 0);
});

test('createdEntries: files absent before and present after, never a directory and never a removal', (t) => {
  const root = tmpDir(t, 'live-writes-created-');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'old.json'), '1');
  fs.writeFileSync(path.join(root, 'data', 'gone.json'), '1');
  const before = treeEntries(root);
  fs.writeFileSync(path.join(root, 'data', 'old.json'), '2');
  fs.rmSync(path.join(root, 'data', 'gone.json'));
  fs.mkdirSync(path.join(root, 'data', 'newdir'));
  fs.writeFileSync(path.join(root, 'data', 'newdir', 'a.sqlite-shm'), '');
  fs.writeFileSync(path.join(root, 'data', 'b.db-wal'), '');
  const after = treeEntries(root);
  const changed = changedEntries(before, after);
  assert.deepEqual(createdEntries(before, after, changed), ['data/b.db-wal', 'data/newdir/a.sqlite-shm']);
});
