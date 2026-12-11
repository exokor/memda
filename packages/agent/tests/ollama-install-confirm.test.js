'use strict';

// The Ollama install step
// is a `curl | sh` pipeline, so it runs only when the request confirms the EXACT command the server
// would run. These tests drive installOllama directly with an injected spawn, so no real installer,
// no curl and no shell ever runs — a refused install must never reach spawn at all.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { getInstallCommand, installOllama } = require('../llm/ollama-setup.js');

const EXPECTED_COMMAND = getInstallCommand(process.platform);

// A stand-in for the child process: one ms of stderr, then a clean exit.
function fakeChild(exitCode = 0, stderr = '') {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.on = child.stderr.on.bind(child.stderr);
  process.nextTick(() => {
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', exitCode);
  });
  return child;
}

function recordingSpawn(exitCode = 0, stderr = '') {
  const calls = [];
  const spawn = (file, args, options) => {
    calls.push({ file, args, options });
    return fakeChild(exitCode, stderr);
  };
  return { spawn, calls };
}

describe('installOllama requires the exact command to be confirmed', () => {
  it('exposes the install command it would run', () => {
    assert.equal(typeof EXPECTED_COMMAND, 'string');
    assert.match(EXPECTED_COMMAND, /^(brew install ollama|curl -fsSL https:\/\/ollama\.com\/install\.sh \| sh)$/);
  });

  it('refuses, with the command in the error, when nothing is confirmed', async () => {
    const { spawn, calls } = recordingSpawn();
    await assert.rejects(
      () => installOllama(null, { spawn }),
      (err) => {
        assert.equal(err.code, 'install_confirm_required');
        assert.equal(err.command, EXPECTED_COMMAND);
        assert.ok(err.message.includes(EXPECTED_COMMAND), 'the refusal must carry the exact command for the UI');
        return true;
      },
    );
    assert.equal(calls.length, 0, 'a refused install must never reach spawn');
  });

  it('refuses a different command and never spawns', async () => {
    const { spawn, calls } = recordingSpawn();
    await assert.rejects(
      () => installOllama(null, { spawn, confirmCommand: 'brew install ollama' === EXPECTED_COMMAND ? 'curl -fsSL https://ollama.com/install.sh | sh' : 'brew install ollama' }),
      (err) => err.code === 'install_confirm_required',
    );
    assert.equal(calls.length, 0);
  });

  it('refuses a non-string confirmation and never spawns', async () => {
    const { spawn, calls } = recordingSpawn();
    await assert.rejects(() => installOllama(null, { spawn, confirmCommand: { command: EXPECTED_COMMAND } }));
    assert.equal(calls.length, 0);
  });

  it('runs the planned argv exactly once when that exact command is confirmed', async () => {
    const { spawn, calls } = recordingSpawn(0);
    const events = [];
    await installOllama((event) => events.push(event), { spawn, confirmCommand: EXPECTED_COMMAND });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'sh');
    assert.deepEqual(calls[0].args, ['-c', EXPECTED_COMMAND]);
    assert.deepEqual(events.map((e) => e.status), ['running', 'done']);
  });

  it('surfaces a non-zero exit as a failure (never a silent success)', async () => {
    const { spawn, calls } = recordingSpawn(1, 'boom');
    await assert.rejects(
      () => installOllama(null, { spawn, confirmCommand: EXPECTED_COMMAND }),
      /Ollama install failed \(exit 1\): boom/,
    );
    assert.equal(calls.length, 1);
  });
});
