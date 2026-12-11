'use strict';

// Restart/resume: compatibility is the content hash of the code a host loaded plus a floor
// version, never the git sha. A differing build is adoptable ('upgrade-pending'); only a floor
// mismatch (or a host that predates the hash) is incompatible.
function hostRuntimeCompatibilityDecision({
  expectedProtocol,
  actualProtocol,
  expectedFloor = 0,
  actualFloor,
  diskClosureHash,
  hostClosureHash,
} = {}) {
  if (actualFloor === undefined || actualFloor === null || Number(actualFloor) !== Number(expectedFloor)) {
    return { compatible: false, reason: 'floor-version-mismatch' };
  }
  if (!hostClosureHash) return { compatible: false, reason: 'host-closure-missing' };
  if (Number(actualProtocol) !== Number(expectedProtocol)) {
    return { compatible: true, reason: 'upgrade-pending', upgrade: 'protocol' };
  }
  if (diskClosureHash !== hostClosureHash) {
    return { compatible: true, reason: 'upgrade-pending', upgrade: 'closure' };
  }
  return { compatible: true, reason: 'compatible' };
}

module.exports = { hostRuntimeCompatibilityDecision };
