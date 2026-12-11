'use strict';

(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.TerminalApplyStall = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  var APPLY_STALL_MS = 5000, APPLY_STALL_REPORT_EVERY_MS = 10000, APPLY_STALL_REPORT_BUDGET = 3,
    APPLY_STALL_QUIET_REPORT_EVERY_MS = 30000;

  // This probe is
  // now REPORT-ONLY -- it never heals, retires, resets, or forces a keyframe. Once a real stall
  // is detected it reports up to `reportBudget` times spaced `reportEveryMs` apart, then falls
  // back to one report every `quietReportEveryMs`, for as long as the stall persists.
  function createApplyPipelineStallProbe(opts) {
    var o = opts || {};
    var stallMs = o.stallMs > 0 ? o.stallMs : APPLY_STALL_MS;
    var reportEveryMs = o.reportEveryMs > 0 ? o.reportEveryMs : APPLY_STALL_REPORT_EVERY_MS;
    var reportBudget = o.reportBudget >= 0 ? o.reportBudget : APPLY_STALL_REPORT_BUDGET;
    var quietReportEveryMs = o.quietReportEveryMs > 0 ? o.quietReportEveryMs : APPLY_STALL_QUIET_REPORT_EVERY_MS;
    var since = 0, sinceReceivedSeq = 0, lastApplied = -1, reports = 0, lastReportAt = 0;
    return {
      // facts: { receivedSeq, appliedSeq, queueDepth, queueRunning, mutationsQueued, mutationsRunning, hidden }
      // appliedSeq = ACKED seq only: callers must NOT fold in a
      // parse-completion mark (a large frame can PARSE and never render/ack, which would look
      // like progress and never stall) or a "settled" seq that also counts cancelled/
      // superseded/rejected frames (a supersede chain under sustained typing -- every frame
      // cancels the previous one, nothing ever renders -- would likewise look like permanent
      // progress and never stall).
      observe: function (facts, nowMs) {
        var f = facts || {}; var now = Number(nowMs) || 0;
        var applied = Number(f.appliedSeq) || 0;
        var received = Number(f.receivedSeq) || 0;
        if (applied !== lastApplied) { lastApplied = applied; since = 0; reports = 0; lastReportAt = 0; }   // progress resets everything
        var backlog = received > applied || Number(f.queueDepth) > 0 || f.queueRunning === true
          || Number(f.mutationsQueued) > 0 || f.mutationsRunning === true;
        if (!backlog || f.hidden === true) { since = 0; sinceReceivedSeq = 0; return { action: 'none', stalledMs: 0 }; }
        if (!since) { since = now; sinceReceivedSeq = received; }
        var stalledMs = now - since;
        if (stalledMs < stallMs) return { action: 'none', stalledMs: stalledMs };
        // Frames must still be ARRIVING for this to be a real apply-pipeline stall: a session
        // whose last received frame was simply rejected (idle-after-rejection) has a frozen
        // receivedSeq and would otherwise misfire forever. This also catches both a single stuck
        // frame (the server sweep keeps forcing keyframes in -> receivedSeq advances) and a
        // supersede chain (each new frame cancels the previous one -> receivedSeq advances,
        // appliedSeq never does).
        if (received === sinceReceivedSeq) return { action: 'none', stalledMs: stalledMs };
        var dueMs = reports < reportBudget ? reportEveryMs : quietReportEveryMs;
        if (!lastReportAt || now - lastReportAt >= dueMs) {
          reports += 1; lastReportAt = now;
          return { action: 'report', stalledMs: stalledMs, reports: reports };
        }
        return { action: 'none', stalledMs: stalledMs };
      },
      snapshot: function () { return { since: since, sinceReceivedSeq: sinceReceivedSeq, reports: reports, lastReportAt: lastReportAt }; },
    };
  }

  return {
    createApplyPipelineStallProbe: createApplyPipelineStallProbe,
    APPLY_STALL_MS: APPLY_STALL_MS,
    APPLY_STALL_REPORT_EVERY_MS: APPLY_STALL_REPORT_EVERY_MS,
    APPLY_STALL_REPORT_BUDGET: APPLY_STALL_REPORT_BUDGET,
    APPLY_STALL_QUIET_REPORT_EVERY_MS: APPLY_STALL_QUIET_REPORT_EVERY_MS,
  };
});
