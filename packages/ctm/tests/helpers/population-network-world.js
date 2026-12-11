'use strict';

// The PARENT half of the four-process multi-hub history qualification
// (tests-integration/multi-machine-roundtrip.test.js).
//
// It forks one `population-network-child.js` process per machine. Each child is a REAL process with
// its own tmpdir/dataDir/$HOME, its own cloned CTM database and its own HTTP origin — so every byte
// that moves between them crosses a real socket and lands in a real persistent database.
//
// THE CHANNEL IS CAUSAL AND CLOSED. `ready` and `closed` are acknowledgements on the same channel as
// `result`, so there is nothing to poll and nothing to sleep on: a promise settles because a real
// event arrived. The only hang guard is the test file's own tier budget, enforced by the launcher.
//
// Ownership and teardown: the helper owns every child it forks, remembers the last N characters of
// each child's stdout/stderr, and folds that tail into ANY fault it raises — so an integration defect
// arrives with the child's own last words attached.

const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CTM_ROOT = path.resolve(__dirname, '../..');
const CHILD_SCRIPT = path.join(__dirname, 'population-network-child.js');
const LOG_TAIL_CHARS = 4000;

function logTail(record) {
  return record.log.length > LOG_TAIL_CHARS ? record.log.slice(-LOG_TAIL_CHARS) : record.log;
}

function createPopulationNetwork({ instances, root }) {
  const records = new Map();
  let stopped = false;

  for (const spec of instances) {
    const instanceId = String(spec.instanceId);
    const base = path.join(root, instanceId);
    records.set(instanceId, {
      instanceId,
      role: String(spec.role || 'leaf'),
      dataDir: path.join(base, 'data'),
      homeDir: path.join(base, 'home'),
      port: Number.isSafeInteger(spec.port) ? spec.port : 0,
      proc: null,
      readyInfo: null,
      // The LAST topology this machine was successfully configured with. A RESTART respawns the same
      // dataDir and the same id, so the child reopens the same durable database and only needs its
      // EPHEMERAL composition back: the parent hands it this retained topology and the child REHYDRATES
      // (load the persisted role + assignment, rebuild runtime/receiver/transports/routes). It is never
      // used to re-commit the durable role or assignment.
      topology: null,
      exitInfo: null,
      closed: false,
      stopWaiters: [],
      nextCommandId: 1,
      pending: new Map(),
      log: '',
    });
  }

  function appendLog(record, chunk) {
    record.log += String(chunk);
    if (record.log.length > LOG_TAIL_CHARS * 4) record.log = record.log.slice(-LOG_TAIL_CHARS * 2);
  }

  function failPending(record, error) {
    for (const pending of record.pending.values()) pending.reject(error);
    record.pending.clear();
  }

  /**
   * A stop is settled by a REAL event, never by a timer: the child's own `closed` acknowledgement (sent
   * only after its HTTP server and database handle are down) or its process exit. Either is causal.
   */
  function resolveStopped(record) {
    if (!record.closed && !record.exitInfo) return;
    const waiters = record.stopWaiters.splice(0);
    for (const waiter of waiters) waiter({ closed: record.closed, exitInfo: record.exitInfo });
  }

  function spawnInstance(record) {
    fs.mkdirSync(record.dataDir, { recursive: true });
    fs.mkdirSync(record.homeDir, { recursive: true });
    return new Promise((resolve, reject) => {
      const proc = fork(CHILD_SCRIPT, [], {
        cwd: CTM_ROOT,
        execArgv: [],
        silent: true,
        env: {
          ...process.env,
          HOME: record.homeDir,
          CTM_DATA_DIR: record.dataDir,
          CTM_INSTANCE_ID: record.instanceId,
          CTM_POP_NET: JSON.stringify({
            instanceId: record.instanceId,
            dataDir: record.dataDir,
            home: record.homeDir,
            port: record.port,
            topology: record.topology,
          }),
        },
      });
      record.proc = proc;
      record.readyInfo = null;
      record.exitInfo = null;
      record.closed = false;
      let readySettled = false;
      const ready = (info) => { if (!readySettled) { readySettled = true; resolve(info); } };
      const fail = (error) => {
        failPending(record, error);
        if (!readySettled) { readySettled = true; reject(error); }
      };
      proc.stdout.on('data', (chunk) => appendLog(record, chunk));
      proc.stderr.on('data', (chunk) => appendLog(record, chunk));
      proc.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'ready') {
          record.readyInfo = message;
          record.port = message.port;
          ready(message);
          return;
        }
        if (message.type === 'fatal') {
          fail(new Error(`${record.instanceId} reported a fatal boot fault: ${message.message}\n${logTail(record)}`));
          return;
        }
        if (message.type === 'result') {
          const pending = record.pending.get(message.id);
          if (!pending) return;
          record.pending.delete(message.id);
          if (message.ok) pending.resolve(message.value);
          else {
            pending.reject(new Error(
              `${record.instanceId} command failed [${message.error && message.error.code}]: `
              + `${message.error && message.error.message}\n${logTail(record)}`,
            ));
          }
          return;
        }
        if (message.type === 'closed') {
          record.closed = true;
          resolveStopped(record);
        }
      });
      proc.on('error', (error) => fail(new Error(`${record.instanceId} spawn failed: ${error.message}\n${logTail(record)}`)));
      proc.on('exit', (code, signal) => {
        // `exit` can fire BEFORE the IPC messages the child flushed just ahead of process.exit(0) are
        // delivered here: a clean `stop` then saw its own `result` arrive after the pending call had
        // already been rejected as "exited early (code=0)". Settle only once the channel is down --
        // `disconnect` is emitted after every
        // buffered message -- so a result the child really sent always wins over the exit.
        const settle = () => {
          // A restart may already have spawned this record's NEXT child (the `closed` ack settles a stop
          // before this exit does): the old process's exit must not mark the new one exited or reject
          // its pending commands.
          if (record.proc !== proc) return;
          record.exitInfo = { code, signal };
          resolveStopped(record);
          record.proc = null;
          fail(new Error(`${record.instanceId} exited early (code=${code} signal=${signal})\n${logTail(record)}`));
        };
        if (proc.connected) proc.once('disconnect', settle);
        else settle();
      });
    });
  }

  async function start() {
    const started = [];
    try {
      // All four boot CONCURRENTLY: their first-boot template builds overlap instead of serialising.
      await Promise.all([...records.values()].map(async (record) => {
        const info = await spawnInstance(record);
        started.push(info);
      }));
      return started;
    } catch (error) {
      // A startup fault must not leave the children that DID come up running: tear them all down
      // before re-throwing the original fault (with its log tail).
      try { await teardown(); } catch { /* the ORIGINAL startup fault is the one to report */ }
      throw error;
    }
  }

  function recordOf(instanceId) {
    const record = records.get(String(instanceId));
    if (!record) throw new Error(`unknown population-network instance: ${instanceId}`);
    if (!record.proc || record.exitInfo) {
      throw new Error(`${record.instanceId} is not running (exit=${JSON.stringify(record.exitInfo)})\n${logTail(record)}`);
    }
    return record;
  }

  function call(instanceId, cmd, args) {
    const record = recordOf(instanceId);
    const id = record.nextCommandId;
    record.nextCommandId += 1;
    return new Promise((resolve, reject) => {
      record.pending.set(id, { resolve, reject });
      record.proc.send({ type: 'command', id, cmd, args }, (error) => {
        if (!error) return;
        record.pending.delete(id);
        reject(new Error(`${record.instanceId} IPC send failed: ${error.message}\n${logTail(record)}`));
      });
    }).then((value) => {
      // Retain only what the machine ACTUALLY accepted: a failed configuration must not become the
      // topology a later restart rehydrates from.
      if (cmd === 'configureTopology' && value && value.ok === true) {
        record.topology = args ? JSON.parse(JSON.stringify(args)) : null;
      }
      return value;
    });
  }

  function awaitStopped(record) {
    if (record.closed || record.exitInfo) return Promise.resolve({ closed: record.closed, exitInfo: record.exitInfo });
    return new Promise((resolve) => record.stopWaiters.push(resolve));
  }

  async function stopInstance(instanceId) {
    const record = records.get(String(instanceId));
    if (!record) throw new Error(`unknown population-network instance: ${instanceId}`);
    // A child that already acknowledged `closed` is stopped even if its exit has not settled yet.
    if (!record.proc || record.closed) return { closed: record.closed, exitInfo: record.exitInfo };
    // The command's own result is the first causal barrier; the `closed` acknowledgement (or the exit)
    // is the second. No sleep, no polling, no forced kill.
    await call(record.instanceId, 'stop');
    return awaitStopped(record);
  }

  async function restartInstance(instanceId) {
    const record = records.get(String(instanceId));
    if (!record) throw new Error(`unknown population-network instance: ${instanceId}`);
    if (record.proc) await stopInstance(instanceId);
    const info = await spawnInstance(record);
    return info;
  }

  async function teardown() {
    const faults = [];
    for (const record of records.values()) {
      if (!record.proc) continue;
      try {
        await stopInstance(record.instanceId);
      } catch (error) {
        faults.push(String(error && error.message));
      }
    }
    if (faults.length) throw new Error(`population-network teardown failed:\n${faults.join('\n---\n')}`);
  }

  async function stopAll() {
    if (stopped) return;
    stopped = true;
    await teardown();
  }

  return {
    start,
    call,
    stopInstance,
    restartInstance,
    stopAll,
    originOf: (instanceId) => {
      const record = records.get(String(instanceId));
      return record && record.port ? `http://127.0.0.1:${record.port}` : '';
    },
    portOf: (instanceId) => {
      const record = records.get(String(instanceId));
      return record ? record.port : 0;
    },
    dataDirOf: (instanceId) => records.get(String(instanceId)).dataDir,
    homeOf: (instanceId) => records.get(String(instanceId)).homeDir,
    // The topology a restart would hand this machine back (null until it has been configured once).
    topologyOf: (instanceId) => records.get(String(instanceId)).topology,
    logOf: (instanceId) => logTail(records.get(String(instanceId))),
    ids: () => [...records.keys()],
  };
}

module.exports = { createPopulationNetwork, CHILD_SCRIPT, CTM_ROOT };
