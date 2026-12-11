// Split entry loader for packages/ctm/server.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-server.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-server.json
// Do not edit by hand; edit the part or init file the code moved to.
// EXCEPT the two load-time pins below: they have to be the FIRST statements of the process's entry
// (the home pin, then the SQLite temp pin -- S.dbModule.initDb() runs at init/04's module load, and a
// part or init file loaded earlier could open a database first), so they cannot live in a part or
// init file. A regeneration must keep both: the home pin creates `<HOME>/.memda` 0700 before anything
// else can create it. See packages/shared/product-home-dir.js.
// Owner-only storage. The FIRST statement of the process -- an `await` cannot sit
// here (the store chain is synchronous: S.dbModule.initDb runs at init/04's module load), so the
// whole check is synchronous. win32: create + verify the `.memda` data root as a private root, then
// verify the profile root; a rejection names the offending SID and stops the boot. Every other
// platform runs nothing. See packages/shared/platform/secure-fs.js.
require('@memda/shared/platform/secure-fs').verifyBootRoots({
  dataRoot: require('node:path').dirname(require('./lib/data-dir').getDataDir()),
  home: require('@memda/shared/platform/fs-path').homeDir(),
});
require('@memda/shared/product-home-dir').ensureProductHomeDir({});
require('@memda/shared/sqlite-tmpdir').pinSqliteTempDir({ dataDir: require('./lib/data-dir').getDataDir() });
const S = require('./server/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./server/parts/01-ws-outbound');
require('./server/parts/02-get-memda');
require('./server/parts/03-complete-restore');
require('./server/parts/04-handle-memda');
require('./server/parts/05-db-owner');
require('./server/parts/06-run-ctm');
require('./server/parts/07-dispatch-mobile');
require('./server/parts/08-get-headless');
require('./server/parts/09-notify-conversation');
require('./server/parts/10-checkpoint-wal');
require('./server/parts/11-authorize-ws');
require('./server/parts/12-golive-preflight');
require('./server/parts/13-remote-terminal');
require('./server/parts/14-record-runtime');
require('./server/parts/15-runtime-dev');
require('./server/parts/16-recent-session');
require('./server/parts/17-schedule-recent');
require('./server/parts/18-smart-routing');
require('./server/parts/19-mark-server');
require('./server/parts/20-api-session');
require('./server/parts/21-api-session-2');
require('./server/parts/22-load-cursor');
require('./server/parts/23-load-messages');
require('./server/parts/24-session-search');
require('./server/parts/25-broadcast-analysis');
require('./server/parts/26-record-lifecycle');
require('./server/parts/27-state-sync');
require('./server/parts/28-terminal-tail');
require('./server/parts/29-provider-waiting');
require('./server/parts/30-wait-state');
require('./server/parts/31-resolve-memda');
require('./server/parts/32-resume-lifecycle');
require('./server/parts/33-fire-resume');
require('./server/parts/34-api-resume');
require('./server/parts/35-cached-snapshot');
require('./server/parts/36-image-delivery');
require('./server/parts/37-execute-geometry');
require('./server/parts/38-handle-client');
require('./server/parts/39-handle-kill');
require('./server/parts/40-smart-routing-2');
require('./server/parts/41-read-stored');
require('./server/parts/42-active-session');
require('./server/parts/43-index-model');
require('./server/parts/44-session-payload');
require('./server/parts/45-restore-identity');
require('./server/parts/46-heartbeat-token');
require('./server/parts/47-refresh-session');
require('./server/parts/48-api-instance');
require('./server/parts/49-mcp-gateway');
require('./server/parts/50-api-capabilities');
require('./server/parts/51-compute-worktree');
require('./server/parts/52-restart-guard');
require('./server/parts/53-restore-task');
require('./server/parts/54-start-deferred');
require('./server/parts/55-set-deferred');
require('./server/parts/56-create-host');
require('./server/parts/57-pid-command');
require('./server/parts/58-api-diagnostics');
require('./server/parts/59-api-diagnostics-2');
require('./server/parts/60-run-boot');
require('./server/init/01');
require('./server/init/02');
require('./server/init/03');
require('./server/init/04');
require('./server/init/05');
require('./server/init/06');
require('./server/init/07');
require('./server/init/08');
require('./server/init/09');
require('./server/init/10');
require('./server/init/11');
require('./server/init/12');
require('./server/init/13');
require('./server/init/14');
