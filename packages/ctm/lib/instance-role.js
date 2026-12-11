'use strict';

// Instance role — the ONE answer to "what kind of instance is this running as?"
//
// Before this, the only question the launch path could ask was `isPrimaryInstance()`
// (lib/ctm-boot-lifecycle.js), which is true ONLY when the data dir is the canonical
// `~/.memda/data`. An INSTALLER-made instance keeps its data under `<installRoot>/data`, so it
// looked exactly like a test: its CLIs got the sandbox CLI env plus the login tripwire
// (lib/login-tripwire.js), and the first legit CLI login was SIGKILLed.
//
// "should this instance's CLIs run sandboxed?" is its own predicate, `shouldSandboxCli(role)`,
// decided from an explicit role — never as `!isPrimaryInstance`.
// The rules below are ordered (first match wins) and fail closed.
//
// Dependency-light on purpose: it pulls in ctm-boot-lifecycle (the one owner of the effective data
// dir / canonical-dir comparison) and the hermetic predicate, never server.js.

const path = require('node:path');
const { isPrimaryInstance, resolveEffectiveDataDir } = require('./ctm-boot-lifecycle');
const { isHermeticTestEnv } = require('./hermetic-agent-launch-guard');

// The installer's own instance marks. The export renames both along with the rest of
// the rebrand text (env var and marker file alike), so the exported tree reads its own
// installer's marks.
const INSTALL_ROOT_ENV = 'MEMDA_INSTALL_ROOT';
const INSTALL_MARKER_FILE = '.create-memda.json';

// Order; the first match wins. Returns { role, reason } — reason is a fixed code, never a path,
// a value or a user identifier, so it is safe to log.
//
//   test       env.NODE_TEST_CONTEXT, or env.CTM_TEST_HERMETIC === '1'   'node-test-context' | 'hermetic'
//   dev        env.DEV_CTM_PORT                                          'dev-port'
//   primary    isPrimaryInstance({ env, configDir })                     'canonical-data-dir'
//   installed  install root + matching marker + matching data dir        'install-marker'
//   unknown    everything else (fail closed)                             'non-canonical',
//                                                                        'install-root-without-marker',
//                                                                        'install-marker-datadir-mismatch',
//                                                                        'install-marker-unreadable'
function resolveInstanceRole({ env = process.env, configDir = null, fs = require('node:fs') } = {}) {
  if (env.NODE_TEST_CONTEXT) return { role: 'test', reason: 'node-test-context' };
  if (isHermeticTestEnv(env)) return { role: 'test', reason: 'hermetic' };
  if (env.DEV_CTM_PORT) return { role: 'dev', reason: 'dev-port' };
  if (isPrimaryInstance({ env, configDir })) return { role: 'primary', reason: 'canonical-data-dir' };

  const installRoot = env[INSTALL_ROOT_ENV];
  if (!installRoot) return { role: 'unknown', reason: 'non-canonical' };

  // Everything below fails closed. `install-root-without-marker` covers both "no marker file"
  // and "a marker that is not an INSTALLED one" — either way this root carries no usable install
  // mark. Any other throw (unreadable file, invalid JSON, a realpath ENOENT) is
  // `install-marker-unreadable`, so a broken/unreadable marker never reads as `installed`.
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(installRoot, INSTALL_MARKER_FILE), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return { role: 'unknown', reason: 'install-root-without-marker' };
    return { role: 'unknown', reason: 'install-marker-unreadable' };
  }
  if (marker === null || typeof marker !== 'object' || Array.isArray(marker)) {
    return { role: 'unknown', reason: 'install-root-without-marker' };
  }
  if (marker.status !== 'installed') return { role: 'unknown', reason: 'install-root-without-marker' };

  // The data-dir match is what stops a test server spawned INSIDE an installed instance from
  // inheriting `installed`: it inherits the install root but has its own temp data dir. Compare
  // REAL paths, so a symlinked data dir compares equal to its physical target. An older marker
  // without `dataDir` falls back to the documented `<root>/data`.
  try {
    const declared = typeof marker.dataDir === 'string' && marker.dataDir
      ? marker.dataDir
      : path.join(installRoot, 'data');
    const effective = resolveEffectiveDataDir({ env, configDir });
    if (fs.realpathSync(effective) !== fs.realpathSync(declared)) {
      return { role: 'unknown', reason: 'install-marker-datadir-mismatch' };
    }
  } catch {
    return { role: 'unknown', reason: 'install-marker-unreadable' };
  }
  return { role: 'installed', reason: 'install-marker' };
}

// Only a primary or a marked installed instance runs its CLIs unsandboxed. Everything
// else — test, dev, unknown, and an undefined/garbage role — stays sandboxed (fail closed).
function shouldSandboxCli(role) {
  return role !== 'primary' && role !== 'installed';
}

module.exports = { resolveInstanceRole, shouldSandboxCli };
