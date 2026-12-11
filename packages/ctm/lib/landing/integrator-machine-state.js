'use strict';

// F10: the box-local `landing.*` git config reader and the `integrator-machine` doctor check, carved
// out of lib/landing/sync-cli.js so that file stays under its size ceiling. This is the same code,
// moved verbatim.
//
// A MIRROR that forwards over the pool must name a POOL MEMBER. An integrator can re-mint its CTM
// instance id, after which the mirror's cached `landing.integratorMachine` no longer matches
// any member and EVERY forward fails PERMANENTLY with `machine_unknown`. This is where a
// box notices: it already holds the roster, so the check is local and read-only.

const { runGitRaw } = require('./git');
const integratorRole = require('./integrator');

/** The local `landing.*` git config value, or null when unset. */
function localConfigValue(cwd, key) {
  const res = runGitRaw(cwd, ['config', '--get', key]);
  const value = res.status === 0 ? String(res.stdout || '').trim() : '';
  return value || null;
}

/**
 * `land doctor`'s `integrator-machine` check. `{ok:true, detail}` when this box is not a pool mirror,
 * or when the id it names is a live member; `{ok:false, detail:<remedy>}` otherwise (a missing key gets
 * its own message). A non-member — or an unreadable roster, which is "cannot tell" — fails, so the
 * caller can count it in `problems`.
 */
async function integratorMachineState(cwd, config) {
  const role = integratorRole.role(config || {}, cwd);
  if (role.role !== 'mirror') return { ok: true, detail: 'not a pool mirror' };
  if (localConfigValue(cwd, 'landing.transport') !== 'pool') return { ok: true, detail: 'not a pool mirror' };
  const machine = localConfigValue(cwd, 'landing.integratorMachine');
  if (!machine) {
    return { ok: false, detail: 'landing.integratorMachine is not set; re-run the switch with --integrator-machine <successor id>' };
  }
  let member = false;
  try {
    const pool = require('../machine-pool').createMachinePool();
    await pool.load();
    member = pool.isMember(machine) === true;
  } catch (error) {
    /* expected: no pool module or no pool state on this box is "no membership proof", not a doctor throw */
  }
  if (member) return { ok: true, detail: machine };
  return { ok: false, detail: `landing.integratorMachine '${machine}' is not a member of this pool; re-run the switch with --integrator-machine <successor id>` };
}

module.exports = { localConfigValue, integratorMachineState };
