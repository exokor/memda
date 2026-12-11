'use strict';
const S = require('./scan/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./scan/parts/01-gitleaks-binary');
require('./scan/parts/02-run-gitleaks');
require('./scan/parts/03-scan-message');
require('./scan/init/01');
// Register the hashed-term check with the engine's ONE id list. init/01 freezes CHECK_IDS
// before this line (the split entry runs the parts first), so the entry re-freezes it with the extra
// id -- the same S.CHECK_IDS that resolveChecks validates `--checks` against -- and re-points the
// re-export the split entry publishes. It is done HERE, in the entry, rather than edited into the
// frozen list's own module, so the check id travels with the module that implements it.
{
  const hashedTerms = require('./hashed-terms');
  S.CHECK_IDS = Object.freeze([...S.CHECK_IDS, hashedTerms.CHECK_ID]);
  S.__module.exports.CHECK_IDS = S.CHECK_IDS;
}
// The `shape` check: structural rules over the SHAPE of unpublished working material (a dated design
// doc name, an ISO date in a comment, a coordination id, a work label, a provenance phrase, a quoted
// sentence). Registered the same way as the hashed-term check, in the entry, so the check id travels
// with the module that implements it. Its block-tier hits are ordinary findings; its rank-tier hits
// are advisory and travel in the report's `rank` list only.
{
  const shape = require('./shape-rules');
  S.CHECK_IDS = Object.freeze([...S.CHECK_IDS, shape.CHECK_ID]);
  S.__module.exports.CHECK_IDS = S.CHECK_IDS;
}
// The private-corpus fingerprint check (`corpus-fp`). Registered here, in the entry, exactly
// like the hashed-term and shape checks above, so `--checks corpus-fp` is accepted by resolveChecks.
// The check's per-file RUN belongs beside the hashed-term and shape dispatch in the scan section
// (tools/privacy/scan/parts/02-run-gitleaks/parts/02-staged-public.js). Contract there: an ABSENT
// corpus file is the normal state of a machine that has none, so the check is a no-op (mirroring the
// hashed-term check's absent private list) and a tree with no corpus is never refused; a
// present-but-malformed corpus leaves the check unmeasured (never a silent clean pass).
{
  const corpusFp = require('./corpus-fp');
  S.CHECK_IDS = Object.freeze([...S.CHECK_IDS, corpusFp.CHECK_ID]);
  S.__module.exports.CHECK_IDS = S.CHECK_IDS;
}
