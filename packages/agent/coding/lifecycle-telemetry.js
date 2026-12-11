'use strict';

const { createPrivacySafeLifecycleTelemetry } = require('@memda/ctm/lib/privacy-safe-lifecycle-telemetry');

function createCodingLifecycleTelemetry({ track = null } = {}) {
  const sink = typeof track === 'function' ? track : require('../telemetry').track;
  return createPrivacySafeLifecycleTelemetry({
    onEvent: (event) => sink(`coding_lifecycle_${event.type.replaceAll('.', '_')}`, event),
    onMetric: (metric) => sink(`coding_lifecycle_metric_${metric.name}`, metric),
  });
}

let sharedTelemetry = null;
function getCodingLifecycleTelemetry() {
  if (!sharedTelemetry) sharedTelemetry = createCodingLifecycleTelemetry();
  return sharedTelemetry;
}

module.exports = { createCodingLifecycleTelemetry, getCodingLifecycleTelemetry };
