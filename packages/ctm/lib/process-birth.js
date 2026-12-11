'use strict';

const path = require('path');
const { execFile } = require('child_process');

function sampleProcessBirth(pid, { python = 'python3', execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    execFileImpl(python, [path.join(__dirname, '..', 'bin', 'process-birth-reader.py'), String(pid)], { timeout: 2000, maxBuffer: 16 * 1024 }, (error, stdout) => {
      if (error && !stdout) return resolve({ state: 'unknown', pid: Number(pid), reason: 'sampler-failed' });
      try {
        const value = JSON.parse(stdout);
        if (!value || !['alive', 'dead', 'unknown'].includes(value.state) || Number(value.pid) !== Number(pid)) throw new Error('bad sampler reply');
        resolve(value);
      } catch { resolve({ state: 'unknown', pid: Number(pid), reason: 'sampler-invalid' }); }
    });
  });
}

module.exports = { sampleProcessBirth };
