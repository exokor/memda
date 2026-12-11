'use strict';

// Fixture teardown + the reserved-directory-handle guard for
// tests-integration/model-proxy-tls.test.js, extracted so that file stays under its 1999-line freeze.
// Pure mechanical move: the scanner, the teardown rule and the failure it raises are unchanged; the entry
// file keeps the `fixtureRoots` ledger and its own file-level `after()` registration, which calls
// runFixtureTeardown() once the whole file's tests are done.
//
// Teardown rule (moved verbatim from the entry file): every throwaway root the entry file creates under
// os.tmpdir() is registered in that file's `fixtureRoots` set AT CREATION -- by
// generateThrowawayCaAndServerCert and the nativeTlsWorkdir/privateDir/clientWorkdir/fencingWorkdir helpers
// there, plus the direct mkdtemp sites in the inspector-contract cases -- so a case that fails before its
// first assertion still leaves nothing behind.
//
// The file-level `after()` removes exactly those LOGGED roots: by then every case has already awaited the
// pool/client it opened to join its worker threads and its inspector child (through its own `finally`, or
// through the client call it awaits), and every suite-level `after()` has closed its proxy and stub
// servers, so a tree is never removed while an owned writer may still be running. Removal is
// recursive+force on the logged root only -- never a glob, a shared os.tmpdir() sweep or a host path -- and
// one undeletable root never hides the others. The per-case `finally` removals already present in the
// entry file stay exactly as they are: they are idempotent with this hook and simply run earlier.

const fs = require('node:fs');
const path = require('node:path');

/**
 * Descriptors of THIS process that still resolve into one of `roots` (Linux-only: /proc/self/fd).
 *
 * A reservation holds a read-only FileHandle on each reserved directory (the attempt and the
 * authority candidate) so its captured dev+ino identity stays sound, and the client deliberately keeps it
 * while a cleanup obligation is outstanding. Only a VERIFIED cleanup (or `client.close()` for a reservation
 * with no obligation) closes it, so a reservation the entry file leaves DEFERRED pins two descriptors until
 * V8 collects the handles -- at which point Node reports `A FileHandle object was closed during garbage
 * collection` as an uncaught exception and the FILE fails at exit while every test passed (the measured
 * flake: 8/10 runs). The GC timing is what made it flaky, so the leak is asserted deterministically by the
 * discharge assertion in the leak case and by the file-level teardown below, instead of being left to
 * whichever run happens to collect the handles.
 * `(deleted)` is stripped because a leaked handle outlives the directory it was opened on.
 */
function nativeLeadFdsUnder(roots) {
  if (process.platform !== 'linux') return [];
  const deletedSuffix = ' (deleted)';
  const hits = [];
  for (const name of fs.readdirSync('/proc/self/fd')) {
    let target;
    try {
      target = fs.readlinkSync(path.join('/proc/self/fd', name));
    } catch {
      continue; // the descriptor closed underneath the scan: nothing is open to report for it.
    }
    const plain = target.endsWith(deletedSuffix) ? target.slice(0, -deletedSuffix.length) : target;
    for (const root of roots) {
      if (plain === root || plain.startsWith(`${root}${path.sep}`)) {
        hits.push(`${name} -> ${target}`);
        break;
      }
    }
  }
  return hits;
}

/**
 * The entry file's file-level teardown, run from its `after()` with its own `fixtureRoots` ledger.
 *
 * The reserved-directory-handle check runs BEFORE the roots go away: every reserved-directory handle must
 * already be released by a verified cleanup or by `client.close()` (the deterministic form of the
 * GC-timing failure nativeLeadFdsUnder documents above). Removal then proceeds exactly as it did inline:
 * recursive+force on each logged root, failures collected rather than thrown mid-loop, and the whole set
 * cleared so a second run of the hook is a no-op.
 */
function runFixtureTeardown(roots) {
  const failures = [];
  const leaked = nativeLeadFdsUnder([...roots]);
  if (leaked.length) {
    failures.push(new Error(
      `a reserved-directory FileHandle outlived its reservation (discharge the deferred cleanup, or close the client): ${leaked.join(', ')}`,
    ));
  }
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      failures.push(new Error(`fixture root was not removed: ${root}: ${(error && error.message) || error}`));
    }
  }
  roots.clear();
  if (failures.length) throw new AggregateError(failures, 'fixture teardown failed');
}

module.exports = { nativeLeadFdsUnder, runFixtureTeardown };
