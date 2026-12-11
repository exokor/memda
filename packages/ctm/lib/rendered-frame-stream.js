'use strict';

const DEFAULT_RENDERED_FRAME_PROBE_CHARS = 32 * 1024;

function advanceRenderedFrameProbe({
  carry = '',
  chunk = '',
  isRenderedFrame,
  maxChars = DEFAULT_RENDERED_FRAME_PROBE_CHARS,
} = {}) {
  const limit = Math.max(256, Number(maxChars) || DEFAULT_RENDERED_FRAME_PROBE_CHARS);
  const candidate = (String(carry || '') + String(chunk || '')).slice(-limit);
  const rendered = typeof isRenderedFrame === 'function' && !!isRenderedFrame(candidate);
  return {
    rendered,
    carry: rendered ? '' : candidate,
  };
}

module.exports = {
  advanceRenderedFrameProbe,
  DEFAULT_RENDERED_FRAME_PROBE_CHARS,
};
