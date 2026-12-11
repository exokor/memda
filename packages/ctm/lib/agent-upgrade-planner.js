'use strict';

// Decides how CTM can upgrade the exact install it uses (derived from the CLI's realpath):
// which command, or, when CTM cannot write to that install, what the user should run.

const fs = require('fs');
const path = require('path');

const DEFAULT_PKGUTIL_TIMEOUT_MS = 2000;
// Absolute: a launchd PATH has /usr/bin but not /usr/sbin, so a bare `pkgutil` is not found.
const PKGUTIL = '/usr/sbin/pkgutil';
const SAFE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const SAFE_SHELL_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

// Manual commands are pasted into a terminal, so every interpolated value is quoted.
function shQuote(value) {
  const text = String(value);
  if (SAFE_SHELL_WORD.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

// Per-agent commands for installs CTM cannot replace. codex and codex-code-mode-host
// ship side by side in the macOS package, so both are updated in place.
const MANUAL_INSTALL = Object.freeze({
  codex: ({ dir, latestVersion, arch, hasSibling, platform }) => {
    if (platform !== 'darwin' || !SAFE_VERSION.test(String(latestVersion || ''))) return [];
    const bins = ['codex'].concat(hasSibling('codex-code-mode-host') ? ['codex-code-mode-host'] : []);
    const triple = `${arch}-apple-darwin`;
    return [{
      label: `Install the official Codex ${latestVersion} release in place`,
      command: `cd "$(mktemp -d)" && dest=${shQuote(dir)}; for b in ${bins.join(' ')}; do curl -fsSL "https://github.com/openai/codex/releases/download/rust-v${latestVersion}/$b-${triple}.tar.gz" | tar -xz && sudo install -m 755 "$b-${triple}" "$dest/$b"; done`,
    }];
  },
});

// Classifies WHO owns the binary CTM uses (from its realpath) and returns the facts
// needed to build the command that updates that exact install.
function _classifyInstall(entry, def) {
  if (!entry || !entry.available) return { source: 'missing' };
  const realpath = entry.realpath || entry.path || '';
  const candidates = [entry.realpath, entry.path].filter(Boolean);
  if (def.id === 'cursor' && candidates.some((p) => p.toLowerCase().includes('/cursor-agent/versions/'))) {
    return { source: 'self-update', realpath };
  }
  for (const p of candidates) {
    const cask = p.match(/^(.*?)\/Caskroom\/([^/]+)\//i);
    if (cask) return { source: 'homebrew-cask', realpath, brewPrefix: cask[1], token: cask[2], brewDir: `${cask[1]}/Caskroom` };
    const cellar = p.match(/^(.*?)\/Cellar\/([^/]+)\//i);
    if (cellar) return { source: 'homebrew', realpath, brewPrefix: cellar[1], formula: cellar[2], brewDir: `${cellar[1]}/Cellar` };
  }
  const npmLatest = def.latest && def.latest['npm-global'];
  if (npmLatest && npmLatest.kind === 'npm') {
    for (const p of candidates) {
      const npm = p.match(/^(.*?)\/lib\/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
      if (npm && npm[2] === npmLatest.package) {
        return { source: 'npm-global', realpath, prefix: npm[1], packageName: npm[2], packageDir: `${npm[1]}/lib/node_modules/${npm[2]}` };
      }
    }
  }
  return { source: def.selfUpdate ? 'self-update' : 'unknown', realpath };
}

function detectInstallSource(entry, def) {
  return _classifyInstall(entry, def).source;
}

function _ioFrom(opts) {
  return {
    accessImpl: opts.accessImpl || ((p) => fs.accessSync(p, fs.constants.W_OK)),
    existsImpl: opts.existsImpl || fs.existsSync,
    platform: opts.platform || process.platform,
    arch: opts.arch || process.arch,
  };
}

function _isWritable(io, targets) {
  return targets.every((target) => {
    try {
      io.accessImpl(target);
      return true;
    } catch { /* expected: an inaccessible path means CTM cannot write it */
      return false;
    }
  });
}

// The paths CTM must be able to write to replace this install.
function _writeTargets(info) {
  if (info.source === 'npm-global') return [info.packageDir];
  if (info.source === 'homebrew-cask' || info.source === 'homebrew') return [info.brewDir];
  return [info.realpath, path.dirname(info.realpath)];
}

// Synchronous, no pkgutil: true when resolveUpgrade would give CTM an automatic upgrade for this candidate.
function canAutoUpgrade(def, candidate, opts = {}) {
  const info = _classifyInstall({ available: true, path: candidate && candidate.path, realpath: candidate && candidate.realpath }, def);
  if (info.source === 'missing' || info.source === 'unknown') return false;
  return _isWritable(_ioFrom(opts), _writeTargets(info));
}

async function _systemPackageOwner(realpath, opts, runCommand) {
  const result = await runCommand(PKGUTIL, ['--file-info', realpath], {
    execFileImpl: opts.execFileImpl,
    timeoutMs: DEFAULT_PKGUTIL_TIMEOUT_MS,
    env: opts.env || process.env,
  });
  if (!result.ok) return null; // pkgutil failure just means we cannot name the package
  const pkgId = (result.stdout.match(/^pkgid:\s*(\S+)/m) || [])[1];
  if (!pkgId) return null;
  return { kind: 'system-pkg', pkgId, pkgVersion: (result.stdout.match(/^pkg-version:\s*(\S+)/m) || [])[1] || '' };
}

function _existingOr(io, file, fallback) {
  return io.existsImpl(file) ? file : fallback;
}

function _manualFor(def, entry, info, latestVersion, io, managedBy) {
  const where = entry.path || def.cli;
  let reason;
  let commands = [];
  if (info.source === 'npm-global') {
    reason = `${def.name} at ${where} is an npm global install under ${info.prefix}, which this user cannot write to, so CTM cannot upgrade it.`;
    commands = [{ label: 'Upgrade with sudo', command: `sudo npm install -g --prefix ${shQuote(info.prefix)} ${shQuote(`${info.packageName}@latest`)}` }];
  } else if (info.source === 'homebrew-cask' || info.source === 'homebrew') {
    reason = `${def.name} at ${where} is managed by Homebrew, but the Homebrew directory (${info.brewDir}) is not writable by this user, so CTM cannot upgrade it. Run the command below as the user that owns Homebrew (brew refuses to run as root).`;
    commands = [{ label: 'Upgrade with Homebrew', command: info.source === 'homebrew-cask' ? `brew upgrade --cask ${shQuote(info.token)}` : `brew upgrade ${shQuote(info.formula)}` }];
  } else {
    const dir = path.dirname(info.realpath);
    const hasSibling = (name) => io.existsImpl(path.join(dir, name));
    const manualInstall = MANUAL_INSTALL[def.id];
    if (manualInstall) {
      commands = manualInstall({
        dir,
        latestVersion,
        hasSibling,
        platform: io.platform,
        arch: io.arch === 'arm64' ? 'aarch64' : 'x86_64',
      });
    }
    reason = managedBy
      ? `${def.name} at ${where} was installed by the macOS package ${managedBy.pkgId}${managedBy.pkgVersion ? ` (${managedBy.pkgVersion})` : ''} and is not writable by this user, so CTM cannot replace it. Packages like this are usually pushed by your organization's device management and update on its schedule.`
      : `${def.name} at ${where} is not writable by this user, so CTM cannot replace it.`;
    if (!commands.length) reason += ' Update it with the tool that installed it.';
  }
  const manual = { reason, commands };
  if (managedBy) manual.managedBy = managedBy;
  return manual;
}

// Decides how (or whether) CTM can upgrade the install it uses; async only for pkgutil.
// runCommand is injected so this module never depends on the version service.
async function resolveUpgrade(def, entry, latestVersion, opts, runCommand) {
  const info = _classifyInstall(entry, def);
  const io = _ioFrom(opts);
  const none = { installSource: info.source, upgradeMode: '', upgradeCommand: '', upgradeExec: null, manual: null };
  if (info.source === 'missing' || info.source === 'unknown') return none;

  const target = info.realpath;
  if (!_isWritable(io, _writeTargets(info))) {
    let managedBy = null;
    if (info.source === 'self-update' && io.platform === 'darwin') managedBy = await _systemPackageOwner(target, opts, runCommand);
    const manual = _manualFor(def, entry, info, latestVersion, io, managedBy);
    return { ...none, installSource: managedBy ? 'system-pkg' : info.source, upgradeMode: 'manual', manual };
  }

  if (info.source === 'npm-global') {
    const npm = _existingOr(io, `${info.prefix}/bin/npm`, 'npm');
    const args = ['install', '-g', '--prefix', info.prefix, `${info.packageName}@latest`];
    return { ...none, upgradeMode: 'npm-global', upgradeExec: { command: npm, args }, upgradeCommand: ['npm'].concat(args).join(' ') };
  }
  if (info.source === 'homebrew-cask' || info.source === 'homebrew') {
    const brew = _existingOr(io, `${info.brewPrefix}/bin/brew`, 'brew');
    const args = info.source === 'homebrew-cask' ? ['upgrade', '--cask', info.token] : ['upgrade', info.formula];
    return { ...none, upgradeMode: info.source, upgradeExec: { command: brew, args }, upgradeCommand: ['brew'].concat(args).join(' ') };
  }
  if (def.selfUpdate) {
    return {
      ...none,
      upgradeMode: 'self-update',
      upgradeExec: { command: entry.path || def.cli, args: def.selfUpdate.args.slice() },
      upgradeCommand: def.selfUpdate.label,
    };
  }
  return none;
}

module.exports = { detectInstallSource, classifyInstall: _classifyInstall, canAutoUpgrade, resolveUpgrade, shQuote, MANUAL_INSTALL, SAFE_VERSION };
