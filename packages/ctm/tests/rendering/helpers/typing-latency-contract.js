'use strict';

const MAIN_CLIENT_ASSET_RE = /(?:^|\/)(?:index\.html|xterm(?:\.min)?\.js|(?:public\/)?js\/(?:stream-view|state-sync-client|main-thread-budget|client-health-main|[^/?#]*(?:renderer|webgl)[^/?#]*)\.js|(?:public\/)?(?:js\/)?vendor\/[^/?#]*(?:xterm|renderer|webgl)[^/?#]*\.js)(?:[?#:]|$)/i;

function scriptSource(script) {
  return String(
    script?.sourceURL
    || script?.source
    || script?.invoker
    || script?.invokerType
    || '',
  );
}

function classifyLoafEntry(entry) {
  const sources = Array.from(entry?.scripts || []).map(scriptSource).filter(Boolean);
  return {
    entry,
    sources,
    attributable: sources.some((source) => MAIN_CLIENT_ASSET_RE.test(source)),
    unrelated: sources.length > 0 && !sources.some((source) => MAIN_CLIENT_ASSET_RE.test(source)),
    unattributed: sources.length === 0,
  };
}

function partitionLoafEntries(entries, limitMs) {
  const result = { attributable: [], unattributed: [], unrelated: [] };
  for (const entry of entries || []) {
    if (!(Number(entry?.duration) > limitMs)) continue;
    const classified = classifyLoafEntry(entry);
    if (classified.attributable) result.attributable.push(classified);
    else if (classified.unattributed) result.unattributed.push(classified);
    else result.unrelated.push(classified);
  }
  return result;
}

function entriesOverlappingWindow(entries, startTime, endTime) {
  return Array.from(entries || []).filter((entry) => {
    const start = Number(entry?.startTime) || 0;
    const end = start + (Number(entry?.duration) || 0);
    return start < endTime && end > startTime;
  });
}

module.exports = {
  MAIN_CLIENT_ASSET_RE,
  classifyLoafEntry,
  entriesOverlappingWindow,
  partitionLoafEntries,
};
