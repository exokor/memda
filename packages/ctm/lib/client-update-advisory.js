'use strict';

function epoch(value) {
  return String(value || '').trim().slice(0, 128);
}

function buildClientUpdateAdvisory(currentEpoch, diskEpoch) {
  const current = epoch(currentEpoch);
  const disk = epoch(diskEpoch);
  if (!current || !disk || current === disk) return null;
  return {
    type: 'client-update-available',
    currentEpoch: current,
    diskEpoch: disk,
    backendRestartRequired: false,
  };
}

module.exports = { buildClientUpdateAdvisory };
