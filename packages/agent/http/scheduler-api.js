'use strict';

const { jsonResponse, readBody } = require('./api-utils');

function getScheduler() {
  const { Scheduler } = require('../lib/scheduler');
  return Scheduler.getInstance ? Scheduler.getInstance() : null;
}

function handleSchedulerApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/memda/scheduler/jobs' && m === 'GET') {
    try {
      const sch = getScheduler();
      if (!sch) return jsonResponse(res, { jobs: [], overrides: {} });
      const jobs = sch.getJobs ? sch.getJobs() : [];
      const overrides = sch.getModelOverrides ? sch.getModelOverrides() : {};
      jsonResponse(res, { jobs, overrides });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // Wake a registered job on demand. `wake(name, reason)` (lib/scheduler.js) makes the job
  // eligible now and ticks at once, still honouring minRefireGapMs, the timeout cooldown and "already
  // running" — the same gates its in-process callers get. Auth is the SAME as the sibling /model route
  // below: this handler sits inside api-memda.js's `handleMemdaApi`, which the listener
  // (server/parts/02-auto-configure.js:73 `isAuthorizedRequest`) admits only for a loopback request or
  // `Authorization: Bearer $MEMDA_API_TOKEN`. No weaker path is added here.
  const schedulerWakeMatch = p.match(/^\/api\/memda\/scheduler\/jobs\/([\w_-]+)\/wake$/);
  if (schedulerWakeMatch && m === 'POST') {
    const jobName = schedulerWakeMatch[1];
    try {
      const sch = getScheduler();
      if (!sch) return jsonResponse(res, { error: 'Scheduler not available' }, 503);
      // `hasJob` is the Scheduler's read-only public view of its job map — never a private reach-in.
      if (!sch.hasJob(jobName)) return jsonResponse(res, { error: 'unknown_job' }, 404);
      jsonResponse(res, sch.wake(jobName, 'http'));
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  const schedulerModelMatch = p.match(/^\/api\/memda\/scheduler\/jobs\/([\w_-]+)\/model$/);
  if (schedulerModelMatch && m === 'POST') {
    const jobName = schedulerModelMatch[1];
    readBody(req).then((body) => {
      try {
        const sch = getScheduler();
        if (!sch) return jsonResponse(res, { error: 'Scheduler not available' }, 503);
        const override = body && Object.keys(body).length > 0 ? body : null;
        const updated = sch.setModelOverride(jobName, override);
        jsonResponse(res, { jobName, override: updated[jobName] || null, allOverrides: updated });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    });
    return true;
  }

  return false;
}

module.exports = {
  handleSchedulerApi,
};
