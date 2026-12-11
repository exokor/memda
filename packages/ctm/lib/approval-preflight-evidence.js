'use strict';
const crypto = require('node:crypto');

// Structure-anchored, not footer-anchored. The footer varies
// by widget shape (a threaded sub-agent approval appends "or o to open
// thread") and is never part of the scoped block. The provider's own
// questionRe/optionRe (the SAME regexes it uses to parse) anchor the block
// instead — deliberately narrow: an unsupported provider or an ambiguous/
// duplicate widget retains the existing viewport fence.
function approvalEvidenceFingerprint(snapshot, providerId, provider = null) {
  const fallback = String(snapshot?.fp || '');
  const text = snapshot?.text;
  if (!provider || !(provider.questionRe instanceof RegExp) || !(provider.optionRe instanceof RegExp)
    || typeof text !== 'string' || text.length > 65536) {
    return { fp: fallback, scoped: false, reason: 'provider_unsupported' };
  }
  const lines = text.split('\n');
  const questionIdx = lines.flatMap((line, i) => provider.questionRe.test(line) ? [i] : []);
  let lastOptionIdx = -1;
  for (let i = 0; i < lines.length; i++) if (provider.optionRe.test(lines[i])) lastOptionIdx = i;
  if (questionIdx.length !== 1 || lastOptionIdx <= questionIdx[0]) {
    return { fp: snapshot.fp, scoped: false, reason: 'approval_block_unscoped' };
  }
  const block = lines.slice(questionIdx[0], lastOptionIdx + 1).join('\n');
  return { fp: 'approval:' + crypto.createHash('sha256').update(block).digest('hex'), scoped: true, reason: '' };
}

// A terminal episode that never wrote to the PTY may be
// released from the registry so its dead identity is never re-supplied.
function isReleasableTerminal(episode) {
  return episode?.phase === 'terminal'
    && ['not_sent', 'not_attempted'].includes(String(episode.delivery?.state || ''));
}

function preflightDiagnostic(a = {}, b = {}) {
  const bounded = n => Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 2147483647) : 0;
  return { approvalScoped: String(a.approvalFp || '').startsWith('approval:'),
    viewportChanged: a.fp !== b.fp, approvalChanged: a.approvalFp !== b.approvalFp,
    frameA: bounded(a.frameGeneration), frameB: bounded(b.frameGeneration),
    queueWaitA: bounded(a.queueWaitMs), queueWaitB: bounded(b.queueWaitMs) };
}

module.exports = { approvalEvidenceFingerprint, isReleasableTerminal, preflightDiagnostic };
