'use strict';

const childProcess = require('node:child_process');
const { assertTestAgentLaunchAllowed } = require('./hermetic-agent-launch-guard');

const INSTALLED = Symbol.for('ctm.testAgentChildProcessGuardInstalled');

function normalizedArgs(args) {
  return Array.isArray(args) ? args : [];
}

function installTestAgentChildProcessGuard() {
  if (globalThis[INSTALLED]) return;
  globalThis[INSTALLED] = true;

  const original = {
    exec: childProcess.exec,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
    execSync: childProcess.execSync,
    spawn: childProcess.spawn,
    spawnSync: childProcess.spawnSync,
  };

  childProcess.spawn = function guardedSpawn(command, args, options) {
    assertTestAgentLaunchAllowed({ cmd: command, args: normalizedArgs(args), env: process.env });
    return original.spawn.call(this, command, args, options);
  };

  childProcess.spawnSync = function guardedSpawnSync(command, args, options) {
    assertTestAgentLaunchAllowed({ cmd: command, args: normalizedArgs(args), env: process.env });
    return original.spawnSync.call(this, command, args, options);
  };

  childProcess.execFile = function guardedExecFile(file, args, options, callback) {
    assertTestAgentLaunchAllowed({ cmd: file, args: normalizedArgs(args), env: process.env });
    return original.execFile.call(this, file, args, options, callback);
  };

  childProcess.execFileSync = function guardedExecFileSync(file, args, options) {
    assertTestAgentLaunchAllowed({ cmd: file, args: normalizedArgs(args), env: process.env });
    return original.execFileSync.call(this, file, args, options);
  };

  childProcess.exec = function guardedExec(command, options, callback) {
    assertTestAgentLaunchAllowed({ cmd: command, env: process.env });
    return original.exec.call(this, command, options, callback);
  };

  childProcess.execSync = function guardedExecSync(command, options) {
    assertTestAgentLaunchAllowed({ cmd: command, env: process.env });
    return original.execSync.call(this, command, options);
  };
}

installTestAgentChildProcessGuard();

module.exports = { installTestAgentChildProcessGuard };
