'use strict';

function terminateProcess(proc, graceMs = 1000) {
  if (!proc || proc.exitCode !== null || proc.signalCode) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let killTimer;
    let failureTimer;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(failureTimer);
      proc.off('exit', onExit);
      proc.off('close', onExit);
      if (error) reject(error); else resolve();
    };
    const onExit = () => finish();
    proc.once('exit', onExit);
    proc.once('close', onExit);
    try { proc.kill('SIGTERM'); } catch (error) { finish(error); return; }
    if (!settled) killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (error) { finish(error); return; }
      if (!settled) failureTimer = setTimeout(() => finish(new Error(`LSP process ${proc.pid} did not exit after SIGKILL`)), graceMs);
    }, graceMs);
  });
}

class LspResource {
  constructor(process, connection = null) {
    this.process = process;
    this.connection = connection;
    this._disposePromise = null;
  }

  dispose() {
    if (this._disposePromise) return this._disposePromise;
    this._disposePromise = (async () => {
      const errors = [];
      if (this.connection) {
        try { this.connection.end(); } catch (error) { errors.push(error); }
        try { this.connection.dispose(); } catch (error) { errors.push(error); }
      }
      try { await terminateProcess(this.process); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'LSP resource cleanup failed');
    })();
    return this._disposePromise;
  }
}

function trackStartup(spawning, key, task) {
  spawning.set(key, task);
  const clear = () => { if (spawning.get(key) === task) spawning.delete(key); };
  task.then(clear, clear);
  return task;
}

module.exports = { LspResource, terminateProcess, trackStartup };
