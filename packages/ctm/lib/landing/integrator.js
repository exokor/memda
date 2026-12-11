'use strict';
// Exactly one box
// moves the landing target and pushes origin. `.ctm.json#landing.integrator` names it by an opaque
// box id; each clone learns its own id from local git config `landing.boxId` (written by
// `land integrator identify`). Absent integrator => every box integrates (the earlier behaviour).
// A box with no boxId while an integrator is configured is a mirror: it never writes origin.
const { execFileSync } = require('node:child_process');

function integratorOf(config) {
  const value = config && typeof config.integrator === 'string' ? config.integrator.trim() : '';
  return value || null;
}

function selfBoxId(cwd) {
  try {
    const out = execFileSync('git', ['config', '--get', 'landing.boxId'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
    return out || null;
  } catch (err) {
    if (err && err.status === 1) return null; /* expected: key unset */
    throw err;
  }
}

function isIntegrator(config, boxId) {
  const integrator = integratorOf(config);
  if (!integrator) return true;
  return typeof boxId === 'string' && boxId === integrator;
}

function role(config, cwd) {
  const integrator = integratorOf(config);
  if (!integrator) return { role: 'integrator', integrator: null, boxId: null, configured: false };
  const boxId = selfBoxId(cwd);
  return { role: isIntegrator(config, boxId) ? 'integrator' : 'mirror', integrator, boxId, configured: true };
}

module.exports = { integratorOf, selfBoxId, isIntegrator, role };
