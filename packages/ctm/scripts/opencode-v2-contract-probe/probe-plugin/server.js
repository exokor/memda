'use strict';

// Probe plugin. It is NOT product
// code (the real plugin lives at lib/opencode-v2-plugin/server.js).
//
// OpenCode 2.x loads this directory from the inline config's `plugins` array and calls `setup(ctx)`
// inside its private server. Its whole job is the one call the contract probe depends on:
// switch the resumed session to the model handed in via `ctx.options`:
//   options = { sessionID: 'ses_...', model: { providerID: 'probe', id: 'm3' } }
// Diagnostics go to $PROBE_PLUGIN_LOG when the probe sets it; nothing else happens here.
//
// Additions:
//   options.log_events        subscribe to ctx.event.subscribe() and log every event (type +
//                             sessionID + a session.created parentID).
//   options.reply_permission  answer each `permission.asked` through ctx.permission.reply()
//                             ({ sessionID, requestID, decision: 'once' }) -- the plugin-visible
//                             reply API found in the 2.2.4 plugin context -- and log the outcome.
// Both are opt-in, so the scenarios that use neither keep the exact behaviour they had.

const fs = require('node:fs');

function log(entry) {
  const file = process.env.PROBE_PLUGIN_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify({ t: Date.now(), pid: process.pid, ...entry }) + '\n');
  } catch { /* expected: probe diagnostics are best-effort and must never break the host */ }
}

// Every subscribed event, as one JSON line: type + sessionID + (session.created) parentID.
// 2.2.4 `session.created` carries `parentID` at the top level of `data`, not under `data.info`.
async function logEvents(ctx, options) {
  try {
    for await (const ev of ctx.event.subscribe()) {
      const data = (ev && ev.data) || {};
      log({
        ev: 'event',
        type: ev && ev.type,
        sessionID: data.sessionID === undefined ? null : data.sessionID,
        parentID: data.parentID || (data.info && data.info.parentID) || null,
        dataKeys: Object.keys(data),
      });

      if (ev && ev.type === 'permission.asked') {
        const request = {
          ev: 'ask',
          requestID: data.id,
          sessionID: data.sessionID,
          action: data.action,
          resources: data.resources,
        };
        log(request);
        if (!options.reply_permission || !ctx.permission || typeof ctx.permission.reply !== 'function') continue;
        try {
          await ctx.permission.reply({ sessionID: data.sessionID, requestID: data.id, decision: 'once' });
          log({ ...request, ev: 'reply.ok' });
        } catch (err) {
          log({ ...request, ev: 'reply.err', err: String((err && (err.message || err)) || err).slice(0, 400) });
        }
      }
    }
  } catch (err) {
    log({ ev: 'event.err', err: String((err && (err.message || err)) || err).slice(0, 400) });
  }
}

async function setup(ctx) {
  const options = ctx.options || {};
  log({
    ev: 'setup',
    options,
    sessionKeys: Object.keys(ctx.session || {}),
    ctxKeys: Object.keys(ctx || {}),
    permissionKeys: Object.keys(ctx.permission || {}),
  });

  if (options.sessionID && options.model) {
    try {
      const result = await ctx.session.switchModel({ sessionID: options.sessionID, model: options.model });
      log({ ev: 'switch.ok', result: result === undefined ? null : String(JSON.stringify(result)).slice(0, 200) });
    } catch (err) {
      log({ ev: 'switch.err', err: String((err && (err.message || err)) || err).slice(0, 400) });
    }
  }

  if (options.log_events && ctx.event && typeof ctx.event.subscribe === 'function') {
    // Detached on purpose: setup must return so the host can take the first prompt.
    logEvents(ctx, options);
  }
}

const plugin = { id: 'ctm.probe2', setup };
module.exports = plugin;
module.exports.default = plugin;
