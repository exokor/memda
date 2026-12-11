'use strict';

const brokenServerIds = new Set();
let brokenReporter = null;
let reporterFailures = 0;

function isLspServerBroken(serverId) {
  return brokenServerIds.has(String(serverId || ''));
}

function markLspServerBroken(serverId) {
  const id = String(serverId || '');
  if (!id || brokenServerIds.has(id)) return false;
  brokenServerIds.add(id);
  if (brokenReporter) {
    try {
      brokenReporter(id);
    } catch {
      reporterFailures += 1;
    }
  }
  return true;
}

function configureLspBrokenReporter(reporter) {
  brokenReporter = typeof reporter === 'function' ? reporter : null;
}

function resetLspHealthForTests() {
  brokenServerIds.clear();
  brokenReporter = null;
  reporterFailures = 0;
}

function lspHealthStatus() {
  return Object.freeze({ brokenServers: brokenServerIds.size, reporterFailures });
}

module.exports = {
  configureLspBrokenReporter,
  isLspServerBroken,
  lspHealthStatus,
  markLspServerBroken,
  resetLspHealthForTests,
};
