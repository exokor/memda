// Split entry loader for packages/ctm/db.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-db.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-db.json
// Do not edit by hand; edit the part or init file the code moved to.
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./db/state'), require.resolve('./db/parts/01-sync-outbox'), require.resolve('./db/parts/02-quick-check'), require.resolve('./db/parts/03-write-lock'), require.resolve('./db/parts/04-runtime-kernel'), require.resolve('./db/parts/05-migrate-to'), require.resolve('./db/parts/06-current-hosted'), require.resolve('./db/parts/07-apply-sync'), require.resolve('./db/parts/08-migrate-to-2'), require.resolve('./db/parts/09-parse-runtime'), require.resolve('./db/parts/10-classify-domain'), require.resolve('./db/parts/11-list-conversation'), require.resolve('./db/parts/12-run-migrations'), require.resolve('./db/parts/13-run-migrations-2'), require.resolve('./db/parts/14-record-sync'), require.resolve('./db/parts/15-reorder-prompts'), require.resolve('./db/parts/16-create-backup'), require.resolve('./db/parts/17-queue-timestamp'), require.resolve('./db/parts/18-list-approval'), require.resolve('./db/parts/19-normalize-review'), require.resolve('./db/parts/20-update-startup'), require.resolve('./db/parts/21-list-session'), require.resolve('./db/parts/22-load-scrollback'), require.resolve('./db/parts/23-get-session'), require.resolve('./db/parts/24-get-session-2'), require.resolve('./db/parts/25-get-session-3'), require.resolve('./db/parts/26-upsert-session'), require.resolve('./db/parts/27-set-session'), require.resolve('./db/parts/28-get-session-4'), require.resolve('./db/init/01'), require.resolve('./db/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./db/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./db/parts/01-sync-outbox');
require('./db/parts/02-quick-check');
require('./db/parts/03-write-lock');
require('./db/parts/04-runtime-kernel');
require('./db/parts/05-migrate-to');
require('./db/parts/06-current-hosted');
require('./db/parts/07-apply-sync');
require('./db/parts/08-migrate-to-2');
require('./db/parts/09-parse-runtime');
require('./db/parts/10-classify-domain');
require('./db/parts/11-list-conversation');
require('./db/parts/12-run-migrations');
require('./db/parts/13-run-migrations-2');
require('./db/parts/14-record-sync');
require('./db/parts/15-reorder-prompts');
require('./db/parts/16-create-backup');
require('./db/parts/17-queue-timestamp');
require('./db/parts/18-list-approval');
require('./db/parts/19-normalize-review');
require('./db/parts/20-update-startup');
require('./db/parts/21-list-session');
require('./db/parts/22-load-scrollback');
require('./db/parts/23-get-session');
require('./db/parts/24-get-session-2');
require('./db/parts/25-get-session-3');
require('./db/parts/26-upsert-session');
require('./db/parts/27-set-session');
require('./db/parts/28-get-session-4');
require('./db/init/01');
require('./db/init/02');
