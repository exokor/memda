'use strict';
// The transport
// carriers of `lib/landing/forward.js` that ride a HOST seam — the scp/ssh default (`sshTransport`)
// and the SAME-HOST carrier (`localTransport`) — plus the two argv/path builders they share with the
// submit path (`integratorCliPath`, `importArgv`) and the timeout those children are bounded by.
//
// This is the second carrier module, beside `lib/landing/forward-pool-transport.js`: both implement the
// two-method seam `{ put(localPath) -> remotePath, exec(argv) -> { status, stdout, stderr } }` that
// `forward.js#send` branches on, so the CLI is testable without ssh and a pool link can replace the
// shell path. Only the host carriers live here; `transportFor` / `carriersFor` and the packet/queue
// machinery stay in `forward.js`, which re-exports every name below unchanged.
//
// This module must NOT require `./forward` — the dependency runs one way only, so `../../bin/
// dependency-lint.js` sees no cycle.

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const { shQuote } = require('./train');
const { landingError, toplevel, commonDir } = require('./git');

// The SAME-HOST carrier — the integrator clone is on
// THIS machine, so the packet is copied into the temp dir and the integrator's own `land import` runs as
// a local child (no scp, no ssh). Selected by local git config `landing.transport = local` (or `deps.via`).
const LOCAL_TRANSPORT = 'local';
// One `ssh` round trip may carry a fetch and a precheck; nothing here is a gate, so this is generous
// and still bounded (a hung integrator must fail the forward, never hold the submitter).
const EXEC_TIMEOUT_MS = 5 * 60 * 1000;
// The CTM project directory inside the tools checkout, derived (never a literal) so the OSS export
// (`packages/ctm`) resolves too — the same `__dirname` walk lib/landing/runner-code.js does.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CTM_DIR = path.relative(LAYOUT_ROOT, path.resolve(__dirname, '..', '..')).split(path.sep).join('/');

// The default transport, as documented at the top of `forward.js`: two local git-config values, no
// credentials of its own, nothing committed and nothing published. A put returns the path the
// integrator will read (the packet is copied into the integrator's temp directory, whose name is
// unique per process and call so two submitters can never collide).
function sshTransport({ remote, repo }) {
  const base = ['-o', 'BatchMode=yes'];
  return {
    put(localPath) {
      const dest = path.join(os.tmpdir(), `land-forward-${process.pid}-${Date.now()}-${path.basename(localPath)}`);
      const res = spawnSync('scp', [...base, '-q', localPath, `${remote}:${dest}`], { encoding: 'utf8' });
      if (res.error || res.status !== 0) {
        throw landingError('integrator_unreachable', `scp to ${remote} failed: ${(res.error && res.error.message) || String(res.stderr || '').trim()}`, { remote, dest });
      }
      return dest;
    },
    exec(argv) {
      const res = spawnSync('ssh', [...base, remote, argv.map(shQuote).join(' ')], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS });
      if (res.error) throw landingError('integrator_unreachable', `ssh to ${remote} failed: ${res.error.message}`, { remote });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    },
  };
}

// The SAME-HOST carrier — `landing.transport = local` + `landing.integratorRepo <abs>`.
// The integrator clone is on THIS machine at `repo`, so this is `sshTransport`'s {put, exec} seam with
// scp/ssh removed: `put` copies the file into the temp dir, `exec` runs the argv as a LOCAL child with
// no shell. Same packet, same `land import`, same receiver dedupe — no new import path.
//
// `repo` is refused (`integrator_unreachable`, with `detail.reason`) when it is not absolute, does not
// exist, or IS this box's own checkout — a clone that forwards to itself could only ever land locally,
// which is the split brain this guards against.
function localTransport({ repo, cwd }) {
  if (!path.isAbsolute(repo)) {
    throw landingError('integrator_unreachable', `landing.integratorRepo ${JSON.stringify(repo)} is not an absolute path`, { detail: { repo, reason: 'not_absolute' } });
  }
  let real;
  try {
    real = fs.realpathSync(repo);
  } catch (error) {
    /* expected: a path that does not exist on this host — the operator has the target wrong */
    throw landingError('integrator_unreachable', `landing.integratorRepo ${JSON.stringify(repo)} does not exist on this host`, { detail: { repo, reason: 'missing' } });
  }
  const sameDir = (dir) => { try { return fs.realpathSync(dir); } catch (error) { void error; return null; } };
  // The `commonDir`'s parent is the checkout a LINKED WORKTREE belongs to; either being `repo` means
  // this box would forward to its own tree.
  if ([toplevel(cwd), path.dirname(commonDir(cwd))].map(sameDir).includes(real)) {
    throw landingError('integrator_unreachable', `landing.integratorRepo ${JSON.stringify(repo)} is this box's own checkout; a same-host forward needs the INTEGRATOR's clone`, { detail: { repo, reason: 'self' } });
  }
  return {
    carrier: LOCAL_TRANSPORT,
    async put(localPath) {
      const dest = path.join(os.tmpdir(), `land-forward-${process.pid}-${Date.now()}-${path.basename(localPath)}`);
      await fsp.copyFile(localPath, dest);
      return dest;
    },
    exec(argv) {
      const res = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS });
      if (res.error) throw landingError('integrator_unreachable', `running ${argv[0]} on this host failed: ${res.error.message}`, { repo });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    },
  };
}

// The integrator-side CLI path on a checkout: `importArgv` and the local forward probe both build it.
function integratorCliPath(integratorRepo) {
  return path.posix.join(integratorRepo, CTM_DIR, 'bin', 'land.js');
}

// The integrator-side command line, as the transport sees it: no shell, no cwd (`--repo` names the
// checkout the import runs in, because ssh does not carry one).
function importArgv(integratorRepo, remoteBundle, remoteProofs, from, session) {
  const cli = integratorCliPath(integratorRepo);
  const argv = ['node', cli, 'import', '--repo', integratorRepo, '--bundle', remoteBundle, '--proofs', remoteProofs, '--from', from, '--json'];
  return session ? [...argv, '--session', session] : argv;
}

module.exports = {
  LOCAL_TRANSPORT,
  EXEC_TIMEOUT_MS,
  sshTransport,
  localTransport,
  integratorCliPath,
  importArgv,
};
