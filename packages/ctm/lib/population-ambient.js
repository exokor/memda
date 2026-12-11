'use strict';

//
// WHY THE GUARD EXISTS. The population runtime is the fleet-wide interest/admission feed that the
// switch's copy phase rides on, and it is deliberately AMBIENT: it runs whenever this process is a
// pool member with a valid assignment. On a dev instance — or any process that copies a real
// primary's DB — "this box holds a pool file" is a COPY, so a reflexive ambient run would make a
// throwaway dev machine send interests to, and accept admissions from, the REAL fleet. That is why
// `allowAmbient` is gated on `INSTANCE_TAG === 'primary'` and nothing else: a dev copy of real data
// must never join the real population.
//
// WHY A DEV POPULATION NEEDS AN OPT-IN. A switch rehearsed between dev instances never leaves
// `target_not_admitted_on_old`, because no interest round ever runs and no target is ever admitted
// The fix cannot be "dev instances are
// ambient" — that is exactly the leak the guard prevents. It is a NARROW, EXPLICIT opt-in.
//
// WHY THE DEV-ID RULE KEEPS THE GUARANTEE. The env var alone would be a footgun: a rehearsal host
// that exported it and then loaded a PRIMARY DB would carry the real instance ids (`ctm-real-1`, a
// real pool, real coordinators) in the copied assignment. Requiring BOTH the tag AND the context's
// own id AND every coordinator id to match `dev-<port>` means a copied real assignment can never
// qualify, whatever the environment says: the ids in it are simply not dev ids. So the opt-in is
// only ever satisfiable by a population that is dev-shaped end to end.
//
// PURE: no IO, no module state, no `process.env` read of its own — the caller passes the environment
// in, so this module can be reasoned about and tested as a total function.

const DEV_ID_RE = /^dev-\d+$/;

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** `coordinatorIds` must be a NON-EMPTY array whose every id is a dev-<port> id. */
function allDevCoordinatorIds(assignment) {
  const ids = isObject(assignment) ? assignment.coordinatorIds : null;
  if (!Array.isArray(ids) || ids.length === 0) return false;
  return ids.every((id) => DEV_ID_RE.test(String(id)));
}

/**
 * May this process run the AMBIENT population protocol?
 *
 *   allowAmbient(instanceTag, ctx, env) -> boolean
 *
 * `'primary'` is the unchanged production answer. Everything else is refused unless the operator
 * explicitly opted this instance into a DEV-ONLY population AND every id in play is a dev id:
 *   - `env.CTM_DEV_POPULATION === '1'`;
 *   - `instanceTag` matches /^dev-\d+$/;
 *   - `ctx` is an object whose `self` matches /^dev-\d+$/;
 *   - `ctx.assignment.coordinatorIds` is a non-empty array of /^dev-\d+$/ ids.
 * Anything else (a missing/odd env, `staging`, a real id, an empty or malformed assignment) is
 * false — fail closed, exactly like the production guard.
 */
function allowAmbient(instanceTag, ctx, env) {
  if (String(instanceTag) === 'primary') return true;
  const environment = isObject(env) ? env : null;
  if (!environment || environment.CTM_DEV_POPULATION !== '1') return false;
  if (!DEV_ID_RE.test(String(instanceTag))) return false;
  if (!isObject(ctx)) return false;
  if (!DEV_ID_RE.test(String(ctx.self))) return false;
  return allDevCoordinatorIds(ctx.assignment);
}

module.exports = { allowAmbient, DEV_ID_RE };
