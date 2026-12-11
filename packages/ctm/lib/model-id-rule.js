'use strict';

// The ONE model-id rule. A model id
// rides argv as the operand of --model / -m, so the only argv hazard is a value the CLI would parse as
// an option: a leading '-' (CWE-88). The first character is a letter, a digit, '@' (Portkey model
// catalog: @slug/model) or '~' (OpenRouter latest alias: ~vendor/x-latest), never '-'. The agent is
// spawned with an argv array and no shell, so '~' is never tilde-expanded.
//
// A leaf module that requires nothing: the session host validates recipes with it, and its closure is
// bounded (tests-integration/host-socket-protocol.test.js), so it must not drag in launch-model-override's
// Claude argv helpers.
const MODEL_ID_RE = /^[A-Za-z0-9@~][A-Za-z0-9._:/@+~\-[\]]*$/;
const MAX_MODEL_ID_LENGTH = 200;

function isValidOverrideModel(model) {
  return typeof model === 'string' && model.length > 0 && model.length <= MAX_MODEL_ID_LENGTH && MODEL_ID_RE.test(model);
}

module.exports = { isValidOverrideModel };
