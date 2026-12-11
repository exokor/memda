'use strict';

// The ONE scatter-gather
// shared by the agent pool search (lib/session-context-locator.js `searchMembers`) and the fleet
// session lists (lib/fleet-session-lists.js). A LEAF module on purpose: it requires nothing, so
// both callers can depend on it without forming a module cycle (dependency-lint `cycles: 0`).
//
// The fan-out is generic — every
// hub reads every pool member, on or off the LAN — so the per-member LEG is a caller decision, not
// this leaf's: `d.legFor(machine)` returns the `(request) => Promise<result>` to dial THAT member
// with (a relay-only member is dialled over the signed peer lane, a plain member over today's
// pool-header HTTP). The leaf itself stays dependency-free: it never asks why a member needs another
// lane, and `d.forward` remains the fallback for every caller that has only one (the agent pool
// search, and every existing test). The caller's `route` rides the request untouched, so the leg
// that owns the op protocol can name the fleet route it is asking for.

/**
 * The scatter-gather. ONE request per member, all in flight at once, under ONE deadline.
 * Every member starts `timeout`; the fan-out settles at `d.deadlineMs` or as soon as every member
 * has answered, whichever is first, and snapshots its three outputs on settle — a member that
 * answers late changes nothing. A thrown/rejected `forward` is a per-member `error`, never thrown.
 *
 * @param {object[]} machines  dialable machine rows
 * @param {{route?:string, pathname:string, search:string, parse:(result)=>({error:true,status:string}|{error:false,rows:object[],body:object})}} request
 * @param {{forward:Function, legFor?:Function, setTimeoutFn:Function, clearTimeoutFn:Function, deadlineMs:number, label:(machine)=>string}} d
 *   `label` names a member (callers pass lib/session-context-locator.js `machineLabel`; it is a
 *   parameter so this leaf module requires nothing and no module cycle can form). `legFor(machine)`
 *   Returns the dialer for ONE member — the RELAY-AWARE caller passes it; every caller that
 *   omits it dials `d.forward` exactly as before.
 * @returns {Promise<{lists:object[], statuses:Map<string,string>, counts:Map<string,number>}>} never rejects
 */
function fanOutMembers(machines, request, d) {
  const list = Array.isArray(machines) ? machines : [];
  const { route, pathname, search, parse } = request || {};
  const label = typeof d.label === 'function' ? d.label : ((machine) => String((machine && machine.instanceId) || ''));
  // The per-member lane. Omitted `legFor` (the agent pool search, every existing test) is the
  // previous single-lane fan-out, byte for byte.
  const legFor = typeof d.legFor === 'function' ? d.legFor : (() => d.forward);
  const statuses = new Map();
  const counts = new Map();
  const lists = [];
  if (!list.length) return Promise.resolve({ lists, statuses, counts });
  return new Promise((resolve) => {
    let settled = false;
    let pending = list.length;
    let timer = null;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timer) d.clearTimeoutFn(timer);
      // Snapshot: a late answer after the deadline must not rewrite what we already reported.
      resolve({ lists: lists.slice(), statuses: new Map(statuses), counts: new Map(counts) });
    };
    timer = d.setTimeoutFn(() => settle(), d.deadlineMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    // Every member answering before the deadline ends the fan-out at once (no gratuitous 2 s wait).
    const note = () => {
      pending -= 1;
      if (pending === 0) settle();
    };
    for (const machine of list) {
      statuses.set(machine.instanceId, 'timeout');
      Promise.resolve()
        .then(() => legFor(machine)({ machine, route, pathname, search, method: 'GET' }))
        .then((result) => {
          const parsed = parse(result);
          if (parsed.error) {
            statuses.set(machine.instanceId, parsed.status);
            note();
            return;
          }
          statuses.set(machine.instanceId, 'ok');
          counts.set(machine.instanceId, parsed.rows.length);
          lists.push({
            machine_id: String(machine.instanceId || ''),
            machine_name: label(machine),
            owner: false, // A fanned-out member is never the owner of the caller's copy
            rows: parsed.rows,
            body: parsed.body,
          });
          note();
        })
        .catch(() => {
          /* HANDLE: one member's failure is a per-machine status, never thrown past the caller */
          statuses.set(machine.instanceId, 'error');
          note();
        });
    }
  });
}

module.exports = { fanOutMembers };
