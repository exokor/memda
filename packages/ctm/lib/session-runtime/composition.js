'use strict';

const { createSessionAttachmentAuthority } = require('./attachment-authority');
const { createSessionAttachmentRegistry } = require('./attachment-registry');
const { createSessionBaselineAuthority } = require('./baseline-authority');
const { createSessionGeometryAuthority } = require('./geometry-authority');
const { createSessionInputAuthority } = require('./input-authority');
const { createSessionPaintAuthority } = require('./paint-authority');
const { createSessionPaintServerAdapter } = require('./paint-server-adapter');
const { createSessionRuntimeRegistry } = require('./registry');

function createSessionRuntimeComposition({
  getSession = () => null,
  recordDiagnostic = () => {},
} = {}) {
  const registry = createSessionRuntimeRegistry();
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  const attachment = createSessionAttachmentAuthority({
    attachmentRegistry,
  });
  const geometry = createSessionGeometryAuthority({ registry });
  const baseline = createSessionBaselineAuthority({ registry });
  const paint = createSessionPaintAuthority({ registry });
  const input = createSessionInputAuthority({ registry, recordDiagnostic });
  const paintAdapter = createSessionPaintServerAdapter({
    authority: paint,
    getSession,
    geometryLease: (_session, sessionId) => geometry.lease(sessionId),
    recordDiagnostic,
  });

  function retireSession(sessionId) {
    return attachmentRegistry.retireSession(sessionId);
  }

  function status() {
    return Object.freeze({
      runtime: registry.status(),
      attachment: attachmentRegistry.status(),
      geometry: geometry.status(),
      baseline: baseline.status(),
      paint: paint.status(),
      input: input.status(),
    });
  }

  return Object.freeze({
    attachment,
    attachmentRegistry,
    baseline,
    geometry,
    input,
    paint,
    paintAdapter,
    registry,
    retireSession,
    status,
  });
}

module.exports = { createSessionRuntimeComposition };
