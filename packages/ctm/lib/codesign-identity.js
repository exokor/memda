'use strict';

// macOS code-signing identity helpers, shared between the CTM server (api-prompts.js, for the
// hotkey + screen-auth helpers) and the standalone daemon-node provisioner (tools/ensure-stable-node.js).
// Kept dependency-free (only Node built-ins) so the provisioner can require it WITHOUT pulling in
// the whole server module (db, queue-engine, approval-agent, …).
//
// Why a stable identity matters: a Developer-ID signature carries a Team Identifier, giving a
// binary a stable, OS-trusted Designated Requirement. macOS keys a TCC grant to that requirement,
// so a Developer-ID (or notarized) binary keeps its grant across rebuilds/restarts; a self-signed
// or ad-hoc binary does not. Without a Developer ID (most end users) we fall back to a stable
// self-signed local cert.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const { execFile } = require('./process-launch');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const SIGN_IDENTITY_CN = 'Memda Local Signing';
const SIGN_KEYCHAIN = path.join(os.homedir(), '.memda', 'memda-signing.keychain-db');

function signLocalCtmBinary(binaryPath, identifier) {
  if (process.platform !== 'darwin' || !fs.existsSync(SIGN_KEYCHAIN)) return false;
  try {
    try {
      execFileSync('security', ['unlock-keychain', '-p', 'memda', SIGN_KEYCHAIN], { stdio: 'ignore' });
    } catch {}
    const certs = execFileSync(
      'security',
      ['find-certificate', '-a', '-c', SIGN_IDENTITY_CN, '-Z', SIGN_KEYCHAIN],
      { encoding: 'utf8' },
    );
    const match = certs.match(/SHA-1 hash:\s*([0-9A-Fa-f]{40})/);
    if (!match) return false;
    try {
      execFileSync(
        'security',
        ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', 'memda', SIGN_KEYCHAIN],
        { stdio: 'ignore' },
      );
    } catch {}
    execFileSync(
      'codesign',
      ['--force', '--sign', match[1], '--identifier', identifier, '--keychain', SIGN_KEYCHAIN, binaryPath],
      { stdio: 'ignore', timeout: 120000 },
    );
    return true;
  } catch {
    return false;
  }
}

// Returns the SHA-1 hash of an available "Developer ID Application" codesigning identity, or ''.
function developerIdIdentityHash() {
  if (process.platform !== 'darwin') return '';
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
    const match = out.match(/([0-9A-Fa-f]{40})\s+"Developer ID Application:[^"]*"/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

// Sign a local CTM helper with the best available identity: Developer ID first (stable team id
// → persistent TCC grant + honored system prompt), else the stable self-signed local cert.
function signCtmBinaryPreferDeveloperId(binaryPath, identifier) {
  const devId = developerIdIdentityHash();
  if (devId) {
    try {
      execFileSync(
        'codesign',
        ['--force', '--sign', devId, '--identifier', identifier, binaryPath],
        { stdio: 'ignore', timeout: 120000 },
      );
      return { signed: true, identity: 'developer-id' };
    } catch {}
  }
  const ok = signLocalCtmBinary(binaryPath, identifier);
  return { signed: ok, identity: ok ? 'self-signed' : null };
}

// Developer-ID-sign a whole .app bundle DIRECTORY (with --deep, so the cloned node exec AND its
// co-located @rpath dylibs in Contents/lib are all covered). Used to give a branded daemon bundle
// (Coding Task Manager.app / Memda.app) a STABLE Team Identifier so its TCC grants persist AND
// macOS keeps showing the bundle's CFBundleName in prompts (Info.plist is untouched by signing).
// Returns { signed, identity }. No-op without a Developer ID (returns { signed:false }) — callers
// fall back to the notarized bare node; we never self-sign here (self-signed gives no stable Team
// ID and re-introduces the per-restart re-prompt this is meant to fix).
function devIdSignBundle(bundleAppDir, identifier) {
  const devId = developerIdIdentityHash();
  if (!devId) return { signed: false, identity: null };
  try {
    execFileSync(
      'codesign',
      ['--force', '--deep', '--sign', devId, '--identifier', identifier, bundleAppDir],
      { stdio: 'ignore', timeout: 120000 },
    );
    return { signed: true, identity: 'developer-id' };
  } catch {
    return { signed: false, identity: null };
  }
}

function localCodeSignIdentifier(binaryPath) {
  if (process.platform !== 'darwin' || !binaryPath || !fs.existsSync(binaryPath)) return '';
  try {
    const out = spawnSync('codesign', ['-dv', '--verbose=4', binaryPath], { encoding: 'utf8' });
    const text = `${out.stdout || ''}\n${out.stderr || ''}`;
    const match = text.match(/^Identifier=(.+)$/m);
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

// The signing Team Identifier, or '' when unsigned/self-signed. Present ⇒ Developer-ID signed.
function localCodeSignTeamId(binaryPath) {
  if (process.platform !== 'darwin' || !binaryPath || !fs.existsSync(binaryPath)) return '';
  try {
    const out = spawnSync('codesign', ['-dv', '--verbose=4', binaryPath], { encoding: 'utf8' });
    const text = `${out.stdout || ''}\n${out.stderr || ''}`;
    const match = text.match(/^TeamIdentifier=(.+)$/m);
    const team = match ? match[1].trim() : '';
    return team === 'not set' ? '' : team;
  } catch {
    return '';
  }
}

async function _fileExists(filePath) {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function developerIdIdentityHashAsync() {
  if (process.platform !== 'darwin') return '';
  try {
    const { stdout } = await execFileAsync(
      'security',
      ['find-identity', '-v', '-p', 'codesigning'],
      { encoding: 'utf8' },
    );
    const match = String(stdout || '').match(/([0-9A-Fa-f]{40})\s+"Developer ID Application:[^"]*"/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

async function signLocalCtmBinaryAsync(binaryPath, identifier) {
  if (process.platform !== 'darwin' || !(await _fileExists(SIGN_KEYCHAIN))) return false;
  try {
    try {
      await execFileAsync('security', ['unlock-keychain', '-p', 'memda', SIGN_KEYCHAIN]);
    } catch {}
    const { stdout } = await execFileAsync(
      'security',
      ['find-certificate', '-a', '-c', SIGN_IDENTITY_CN, '-Z', SIGN_KEYCHAIN],
      { encoding: 'utf8' },
    );
    const match = String(stdout || '').match(/SHA-1 hash:\s*([0-9A-Fa-f]{40})/);
    if (!match) return false;
    try {
      await execFileAsync(
        'security',
        ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', 'memda', SIGN_KEYCHAIN],
      );
    } catch {}
    await execFileAsync(
      'codesign',
      ['--force', '--sign', match[1], '--identifier', identifier, '--keychain', SIGN_KEYCHAIN, binaryPath],
      { timeout: 120000 },
    );
    return true;
  } catch {
    return false;
  }
}

async function signCtmBinaryPreferDeveloperIdAsync(binaryPath, identifier) {
  const devId = await developerIdIdentityHashAsync();
  if (devId) {
    try {
      await execFileAsync(
        'codesign',
        ['--force', '--sign', devId, '--identifier', identifier, binaryPath],
        { timeout: 120000 },
      );
      return { signed: true, identity: 'developer-id' };
    } catch {}
  }
  const signed = await signLocalCtmBinaryAsync(binaryPath, identifier);
  return { signed, identity: signed ? 'self-signed' : null };
}

async function devIdSignBundleAsync(bundleAppDir, identifier) {
  const devId = await developerIdIdentityHashAsync();
  if (!devId) return { signed: false, identity: null };
  try {
    await execFileAsync(
      'codesign',
      ['--force', '--deep', '--sign', devId, '--identifier', identifier, bundleAppDir],
      { timeout: 120000 },
    );
    return { signed: true, identity: 'developer-id' };
  } catch {
    return { signed: false, identity: null };
  }
}

async function _codeSignDetailsAsync(binaryPath) {
  if (process.platform !== 'darwin' || !binaryPath || !(await _fileExists(binaryPath))) return '';
  try {
    const { stdout, stderr } = await execFileAsync(
      'codesign',
      ['-dv', '--verbose=4', binaryPath],
      { encoding: 'utf8' },
    );
    return `${stdout || ''}\n${stderr || ''}`;
  } catch (error) {
    return `${error?.stdout || ''}\n${error?.stderr || ''}`;
  }
}

async function localCodeSignIdentifierAsync(binaryPath) {
  const match = (await _codeSignDetailsAsync(binaryPath)).match(/^Identifier=(.+)$/m);
  return match ? match[1].trim() : '';
}

async function localCodeSignTeamIdAsync(binaryPath) {
  const match = (await _codeSignDetailsAsync(binaryPath)).match(/^TeamIdentifier=(.+)$/m);
  const team = match ? match[1].trim() : '';
  return team === 'not set' ? '' : team;
}

module.exports = {
  SIGN_IDENTITY_CN,
  SIGN_KEYCHAIN,
  signLocalCtmBinary,
  developerIdIdentityHash,
  signCtmBinaryPreferDeveloperId,
  devIdSignBundle,
  localCodeSignIdentifier,
  localCodeSignTeamId,
  signLocalCtmBinaryAsync,
  developerIdIdentityHashAsync,
  signCtmBinaryPreferDeveloperIdAsync,
  devIdSignBundleAsync,
  localCodeSignIdentifierAsync,
  localCodeSignTeamIdAsync,
};
