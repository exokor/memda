'use strict';
/*
 * Post-flip read-routing CENSUS — DEV instrument, loaded via `node -r`.
 *
 * WHY: after a domain-split flip, core/telemetry tables are RENAMED to
 * _retired_split__* in the base file. Any code path that still reads/writes a
 * core/telemetry table on the BASE handle (bare getDb() on the main thread or the
 * base owner-worker, or a handle passed down from such a call site) throws
 * "no such table: X" at prepare — which BRICKS a flipped boot (see the hosted-identity
 * and db-owner startup failures). Static greps miss these (worker-dispatch context,
 * handles passed as params, dynamic SQL), so this is the reliable enumerator: it is the
 * census the ctm-perf skill prescribes over whack-a-mole.
 *
 * WHAT: patches better-sqlite3 prepare on the BASE handle (…/task-manager.db) only. On a
 * prepare that fails with "no such table: X" where X is a classified core/telemetry table:
 *   - records {table, domain, sql-snippet, call-site chain, count}
 *   - REDIRECTS by re-preparing the SQL on that domain's sibling handle, so the boot
 *     SURVIVES and one flipped boot yields the COMPLETE list (single-domain reads work;
 *     a cross-domain statement that also fails on the sibling is marked `hard` and served
 *     a no-op stub). The redirect is census-only scaffolding, NOT a production fallback.
 *
 * USAGE (dev only — never the primary):
 *   CTM_DB_DOMAIN_SPLIT=1 \
 *   CTM_FLIP_CENSUS_OUT=/tmp/flip-census.json \
 *   NODE_OPTIONS="-r $PWD/packages/ctm/bin/flip-read-census-preload.js" \
 *   bash tools/dev.sh --fresh        # empty DB fast-forward-flips → covers data-INDEPENDENT paths
 * For data-DEPENDENT + worker paths: point dev at a real-data copy, flip via
 * bin/run-domain-split-migration.js, boot with this preload, exercise the API, then
 * `kill -USR2 <dev-pid>` to dump. NODE_OPTIONS -r propagates to worker threads, so each
 * thread keeps its own census (SIGUSR2 dumps the receiving thread; workers dump on exit).
 */
const path = require('path');
const fs = require('fs');
const CTM_ROOT = path.resolve(__dirname, '..');
const OUT = process.env.CTM_FLIP_CENSUS_OUT || '/tmp/flip-census.json';
let TABLE_DOMAINS = {};
let resolveDomainDbPath = null;
try { ({ TABLE_DOMAINS } = require(path.join(CTM_ROOT, 'lib/db-domains'))); } catch (e) { console.error('[flip-census] db-domains load failed', e.message); }
try { ({ resolveDomainDbPath } = require(path.join(CTM_ROOT, 'lib/domain-db-paths'))); } catch (e) { console.error('[flip-census] domain-db-paths load failed', e.message); }

let Database;
try { Database = require(path.join(CTM_ROOT, 'node_modules/better-sqlite3')); }
catch { try { Database = require('better-sqlite3'); } catch (e) { console.error('[flip-census] better-sqlite3 load failed', e.message); return; } }

const census = new Map();
const siblingHandles = new Map();
const NOSUCH = /no such table:\s*([A-Za-z0-9_]+)/;
const SKIP = /flip-read-census|sqlite-write-lock|better-sqlite3|node:|main-db-census|sync-io-census/;

const domainOf = (t) => TABLE_DOMAINS[t];
const baseOf = (filename) => filename && /task-manager\.db$/.test(filename);
function siblingHandle(baseName, domain) {
  if (siblingHandles.has(domain)) return siblingHandles.get(domain);
  let h = null;
  try { h = new Database(resolveDomainDbPath(domain, baseName, { splitEnabled: true, flipped: true }), { readonly: false }); }
  catch (e) { console.error('[flip-census] sibling open failed', domain, e.message); }
  siblingHandles.set(domain, h);
  return h;
}
function callSite() {
  const s = new Error().stack.split('\n').slice(2);
  const frames = [];
  for (const line of s) {
    if (SKIP.test(line)) continue;
    const m = line.match(/at\s+([^\s(]+)\s*\(([^)]+)\)/) || line.match(/at\s+()(.+)/);
    if (!m) continue;
    frames.push({ fn: m[1] || '(anon)', loc: (m[2] || '').replace(CTM_ROOT + '/', '').replace(/^.*worktrees\/[^/]+\//, '') });
    if (frames.length >= 3) break;
  }
  if (!frames.length) return { fn: '(unknown)', loc: '', chain: '' };
  return { fn: frames[0].fn, loc: frames[0].loc, chain: frames.map((f) => `${f.fn}@${f.loc}`).join(' <- ') };
}
function record(table, domain, sql, hard) {
  const cs = callSite();
  const key = `${domain}:${table}:${cs.loc}`;
  const r = census.get(key) || { table, domain, fn: cs.fn, loc: cs.loc, chain: cs.chain, hard: !!hard, count: 0, sql: sql.replace(/\s+/g, ' ').slice(0, 120) };
  r.count++; if (hard) r.hard = true;
  census.set(key, r);
}
function stub() { return { get: () => undefined, all: () => [], run: () => ({ changes: 0, lastInsertRowid: 0 }), iterate: function* () {}, pluck: () => stub(), raw: () => stub(), bind: () => stub(), columns: () => [] }; }

const origPrepare = Database.prototype.prepare;
Database.prototype.prepare = function patchedPrepare(sql) {
  if (!baseOf(this.name)) return origPrepare.call(this, sql);
  try { return origPrepare.call(this, sql); }
  catch (err) {
    const m = NOSUCH.exec(err.message || '');
    if (!m) throw err;
    const domain = domainOf(m[1]);
    if (domain !== 'core' && domain !== 'telemetry') throw err;
    const sib = siblingHandle(this.name, domain);
    if (sib) { try { const st = origPrepare.call(sib, sql); record(m[1], domain, sql, false); return st; } catch { record(m[1], domain, sql, true); return stub(); } }
    record(m[1], domain, sql, true);
    return stub();
  }
};

function dump() {
  const rows = [...census.values()].sort((a, b) => (b.hard - a.hard) || b.count - a.count);
  try { fs.writeFileSync(OUT, JSON.stringify({ total: rows.length, hard: rows.filter((r) => r.hard).length, rows }, null, 2)); } catch {}
  console.error(`[flip-census] dumped ${rows.length} unique sites (${rows.filter((r) => r.hard).length} hard) -> ${OUT}`);
}
process.on('SIGUSR2', dump);
process.on('exit', dump);
console.error('[flip-census] armed (base-handle prepare interception; DEV instrument)');
