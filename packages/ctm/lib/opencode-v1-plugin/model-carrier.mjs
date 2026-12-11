// The OpenCode 1.x model carrier.
//
// A resumed 1.x TUI re-sends the model its conversation recorded on every prompt (the TUI syncs its
// model from the last user message once per session, prompt/index.tsx:311-331), so `--model` on a
// resume is ignored (upstream #53806). A SERVER plugin's `chat.message` hook can rewrite
// `output.message.model` before the request is made, so this file is what carries a prompted tab's
// switch: CTM adds this one file to the launch's inline `plugin` array and sets the target ref and the
// resumed session id in the spawn env (`CTM_OPENCODE_SWITCH_MODEL`, `CTM_OPENCODE_SWITCH_SESSION`).
//
// The rewrite is NOT unconditional: the first model seen on the target session is `from`,
// and only a prompt still arriving on `from` is rewritten. Any other model is a pick the user made in
// the TUI itself, which wins — the carrier disarms for good rather than fighting it.
//
// Loaded by OpenCode 1.x under Bun: ESM, no imports. It NEVER throws — a carrier failure leaves the
// prompt on its own model (the chip then never settles), which is strictly better than failing a
// user's turn.
export const CtmModelCarrier = async () => {
  const target = process.env.CTM_OPENCODE_SWITCH_MODEL || '';      // 'provider/model' (first '/' splits)
  const sessionID = process.env.CTM_OPENCODE_SWITCH_SESSION || '';
  const cut = target.indexOf('/');
  if (!sessionID || cut <= 0 || cut === target.length - 1) return {};
  const providerID = target.slice(0, cut), modelID = target.slice(cut + 1);
  let from = null, off = false;
  return { 'chat.message': async (input, output) => {
    try {
      const m = output && output.message && output.message.model;
      if (off || !m || !input || input.sessionID !== sessionID) return;
      const key = m.providerID + '/' + m.modelID;
      if (from === null) from = key;
      if (key !== from) { off = true; return; }                  // the user picked in the TUI
      output.message.model = { ...m, providerID, modelID };
    } catch { /* expected: a carrier failure leaves the prompt on its own model; the chip never settles */ }
  } };
};
