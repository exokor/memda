'use strict';
const S = require('../state');
const prule = require('../parts/01-rule');

S.HTTP_AUTH_RULES = Object.freeze([
  prule.exact('GET', '/api/auth/me', 'read', false, 'never'),
  // The atomic auth+manifest identity read — same class as
  // /api/auth/me and /api/instance/manifest (read scope, no step-up).
  prule.exact('GET', '/api/auth/identity', 'read', false, 'never'),
  prule.exact('GET', '/api/auth/rules', 'admin', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/auth/device-claims', 'admin', true, 'remote', { loopbackOnly: true, standbyRefused: true }), // A NEW phone pairing/claim is coordinator-owned — read-only on the standby
  prule.regex('PATCH', /^\/api\/auth\/device-claims\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/auth\/device-claims\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('GET', '/api/auth/pairing-requests', 'admin', false, 'never', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/auth\/pairing-requests\/[^/]+\/(?:approve|reject)$/, 'admin', true, 'remote', { loopbackOnly: true }),
  // The phone-access orchestrator.
  // Admin + loopbackOnly and NOT peerControl — the whole point is that a phone, a relay, a reach
  // principal or the shared pool bearer can never reach it; the owner's own loopback (and the
  // `*.localhost` SSH forward, which is loopback on the target) is the only channel.
  // The four sit beside the pairing-request rows above because they act on exactly those rows.
  prule.exact('GET', '/api/phone-access/plan', 'admin', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/phone-access/approve', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/phone-access/reject', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/phone-access/anchor-facts', 'admin', false, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/auth/devices', 'admin', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/auth/device-duplicates/revoke', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('PATCH', /^\/api\/auth\/devices\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/auth\/devices\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/auth/revoke-all', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('GET', '/api/auth/audit', 'admin', false, 'never', { loopbackOnly: true }),
  // Mutation true here only applies the browser-origin gate; `rateKind: 'default'` keeps this
  // row charged to the bucket it had before the flip (the WS handshake asks for a ticket on every
  // connect — lib/auth-rate-limit.js rateKindForRule would otherwise move it to `mutation`).
  prule.exact('POST', '/api/auth/ws-ticket', 'read', true, 'never', { rateKind: 'default' }),
  prule.exact('POST', '/api/auth/begin-step-up', 'read', true, 'never'),
  prule.exact('POST', '/api/auth/finish-step-up', 'read', true, 'never'),
  prule.exact('POST', '/api/auth/register-passkey', 'respond', true, 'remote'),
  prule.exact('POST', '/api/auth/revoke-self', 'read', true, 'remote'),

  prule.exact('GET', '/api/push/vapid-public-key', 'read', false, 'never'),
  prule.exact('POST', '/api/push/subscribe', 'respond', true, 'remote'),
  prule.exact('DELETE', '/api/push/subscribe', 'respond', true, 'remote'),
  prule.regex('DELETE', /^\/api\/push\/subscribe\/[^/]+$/, 'respond', true, 'remote'),
  prule.exact('POST', '/api/push/test', 'respond', true, 'remote'),
  prule.exact('GET', '/api/push/settings', 'read', false, 'never'),
  prule.exact('PUT', '/api/push/settings', 'respond', true, 'remote'),

  prule.exact('GET', '/api/phone/health', 'read', false, 'never'), prule.exact('POST', '/api/phone/return-receipt', 'read', true, 'never'), // The phone's bounded return receipt, same principal+scope class as the health read beside it (the paired device token calls it; never a step-up); mutation: true because it writes a runtime-event row, so the Origin / Sec-Fetch-Site gate runs (auth-rules-mutation-census)
  prule.exact('GET', '/api/phone/admin-health', 'admin', false, 'never', { loopbackOnly: true }),

  prule.exact('GET', '/api/remote/status', 'read', false, 'never'),
  prule.exact('GET', '/api/remote/registry', 'read', false, 'never'),
  // The phone's status poll for a
  // BOX-owned session is forwarded by its anchor to the box that ran the command, so the box must
  // admit the pool peer bearer on this read. FLAG ONLY — scope/mutation/step-up are exactly what
  // every other caller is evaluated against, and the read is namespace-scoped, so a peer can only
  // ever see the rows its OWN anchor caused.
  prule.exact('GET', '/api/remote/submissions', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('GET', '/api/remote/audit', 'admin', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/remote/pairing-claims', 'admin', true, 'remote', { loopbackOnly: true }),
  // The ONE owner-routing
  // choke point — an authorized phone envelope is forwarded whole, with the phone's id, to the box
  // that owns the session, and the box runs it through this same route and pipeline. FLAG ONLY: the
  // tuple every other caller sees (respond / mutate / never step-up) is unchanged, and the envelope
  // layer (lib/remote-relay-protocol.js `authDecision`) still bounds a peer to
  // PHONE_OWNER_ROUTED_TYPES with `enabled` enforced.
  prule.exact('POST', '/api/remote/messages', 'respond', true, 'never', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/remote\/devices\/[^/]+\/revoke$/, 'admin', true, 'remote', { loopbackOnly: true }),
  // A phone attachment that
  // names a BOX session is stream-forwarded to the owner, because the path in the prompt must exist
  // on the machine that runs the agent. FLAG ONLY — same tuple for every other caller.
  prule.exact('POST', '/api/mobile/attachments/upload', 'respond', true, 'never', { reach: 'drive', peerControl: true }),
  // The box-side
  // image-draft family a hub forwards for a MIRROR session. Only the `peerControl` flag is added —
  // scope, mutation and step-up are unchanged for every other caller.
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/image-drafts(?:\/[^/]+\/content)?$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  // The session
  // image SERVE — the GET sibling of the image store below, and the URL a box session's conversation
  // thumbnails name. Flag only: scope/mutation/step-up are exactly the image-draft read tuple above.
  // HEAD is its own row because lib/auth-rules.js matches the method EXACTLY (measured:
  // a GET row answers HEAD with `false`), and the client's image probe sends HEAD.
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/images\/[^/]+$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.regex('HEAD', /^\/api\/sessions\/[^/]+\/images\/[^/]+$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  // The child transcript and the native runtime live on the BOX that owns a mirror
  // session, so the review read is forwarded over the peer bearer. Flag only — scope/mutation/step-up
  // are byte-for-byte what every other caller is evaluated against.
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/native-subagents\/[^/]+\/messages$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  // A routed worker's own read-only
  // transcript page. Same posture as its native sibling -- GET, read scope, non-mutation, never
  // step-up. Worker lifecycle (resume/kill/retire) stays on its own stronger rules.
  // A
  // BOX-owned lead's routed-worker transcript is read on the box too, over the same peer bearer.
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/worker-transcript\/messages$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/image-drafts$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  // The session
  // image store is answered by the box that RUNS the session, over the peer bearer — same mutation
  // class as the image-draft writes beside it (respond + no step-up), plus the peer flag the pairing
  // meta-test (tests/peer-control-auth.test.js) looks for.
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/images$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/queue-send$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('PUT', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('DELETE', /^\/api\/sessions\/[^/]+\/image-drafts$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('DELETE', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/delivery$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/freeze$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/submit$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  // Retry only flips failed->ready so the
  // reconciler re-delivers; same mutation class as the other draft-lifecycle routes above.
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/retry$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),

  prule.exact('POST', '/api/permissions/memda-check', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/permissions/check', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/permissions/memda-register', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/permissions/memda-record', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/internal/model-registry/changed', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/permissions\/memda\/[^/]+\/resolve$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/permissions\/[^/]+\/resolutions$/, 'respond', true, 'remote'),
  prule.exact('GET', '/api/permissions/doctor', 'admin', false, 'remote', { loopbackOnly: true }),

  prule.exact('GET', '/api/setup/network', 'admin', false, 'never'),
  // The egress-proxy surface, admin beside the transport
  // rows above (a route with no rule is 403 `auth_rule_missing`). status is a read-class GET; the two POSTs and
  // the PUT are state-changing (`mutation: true`). `loopbackOnly` on PUT and detect, because the setting decides
  // where ALL this machine's model traffic goes and detect opens local TCP probes; the on-demand check stays
  // reachable off-loopback — it dials the provider host the caller already talks to and writes nothing.
  prule.exact('GET', '/api/egress/status', 'admin', false, 'never'),
  prule.exact('POST', '/api/egress/check', 'admin', true, 'never'),
  prule.exact('POST', '/api/egress/detect', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('PUT', '/api/egress/proxy', 'admin', true, 'never', { loopbackOnly: true }),
  // The relay's RETIRED setup paths. They answer 308 + Location to the relay plugin's
  // own routes (/api/plugins/relay/*), which core authorises from the plugin's declared
  // `local-only` access — admin + loopbackOnly, no step-up. These rows must exist and must say
  // loopbackOnly: without them the POSTs would fall through to the generic `/^\/api\/setup\//`
  // row above (remote step-up) and the GET would have no rule at all. They go away with the
  // 308 aliases (repo: lib/api/setup-network.js RELAY_ALIAS_SUNSET, 30 days).
  prule.exact('POST', '/api/setup/network/relay/enroll', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/setup/network/relay/rotate-secret', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/setup/network/relay/usage', 'admin', false, 'never', { loopbackOnly: true }),
  // The service status and install routes, moved with the rest (/api/plugins/relay/service and
  // /install-service); same alias contract and sunset.
  prule.exact('GET', '/api/setup/network/relay/service', 'admin', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/setup/network/relay/install-service', 'admin', true, 'never', { loopbackOnly: true }),
  // The hub machine registry. Same
  // posture as the setup routes above — the registry decides which boxes this CTM will dial and
  // trusts them with peer-control later, so it is an admin act and it is LOCAL-ONLY:
  // loopbackOnly, which (packages/shared/request-provenance.js) already refuses any forwarded/relayed
  // request. Registration is a user action in Settings → Machines (no flag).
  // loopbackOnly is RELAXED — the phone reads GET /api/machines off-LAN (public/m/app.js:13348) and phone parity (no phone-only machine feature) makes the management rows reachable too; the rows carry URLs/hostnames and a credential CLASS WORD, never a token (peerCredential: 'pool'|'env'|'missing').
  //   GET  /api/machines            read, no step-up, NOT loopbackOnly
  //   POST /api/machines            admin + step-up remote, NOT loopbackOnly
  //   POST /api/machines/:id/remove admin + step-up remote, NOT loopbackOnly
  prule.exact('GET', '/api/machines', 'read', false, 'never'),
  // The per-box
  // health-transition LEDGER read — a plain read of a hub-local history with no secret in it, so it
  // is exactly the GET /api/machines class (read scope, no step-up, not loopbackOnly) and NOT
  // peerControl (the peer bearer is for machine-to-machine calls; this is a hub-local user act). Same
  // path pattern as lib/api/machines.js's registration (an auth rule never captures the id, exactly
  // like the :id/remove row below).
  prule.regex('GET', /^\/api\/machines\/[^/]+\/health-history$/, 'read', false, 'never'),
  prule.exact('POST', '/api/machines', 'admin', true, 'remote', { standbyRefused: true }), // Machine DIRECTORY write — coordinator-owned, read-only on the standby
  prule.regex('POST', /^\/api\/machines\/[^/]+\/(?:remove|lan-repin)$/, 'admin', true, 'remote', { standbyRefused: true }), // The owner re-verify (same tuple; no peer-control). Directory write — read-only on the standby
  // The
  // ONE-SKILL exchange, hub side. Import WRITES into the hub user's own skill root (an explicit,
  // reviewed act, with a backup) and retire moves the box's copy aside — so both are the same
  // admin + step-up remote tuple as POST /api/machines, NOT loopbackOnly (a phone reaches a member
  // through the hub's ?machine= proxy), and NOT peerControl (the peer bearer is for machine-to-machine
  // calls; these are hub-local user acts — pinning it false is what keeps
  // tests/peer-control-auth.test.js's exact set honest). The exclude-plugins row edits one hub-side
  // file's list for this machine, so it carries the same tuple.
  prule.regex('POST', /^\/api\/machines\/[^/]+\/skills\/(?:import|retire)$/, 'admin', true, 'remote'),
  prule.regex('PUT', /^\/api\/machines\/[^/]+\/skills\/exclude-plugins$/, 'admin', true, 'remote'),
  // The HUB end of "Remove from <box>" —
  // it deletes rows on ANOTHER machine (which is exactly why the hub must not do it locally), so it
  // is the same admin + step-up remote tuple as its neighbours and NOT peerControl: the peer bearer
  // is for machine-to-machine calls, and this is a hub-local user act (the human did the passkey
  // ceremony on the hub; tests/peer-control-auth.test.js pins the unflagged set). The regex is
  // byte-identical to lib/api/machines.js's registration.
  prule.regex('POST', /^\/api\/machines\/[^/]+\/models\/remove$/, 'admin', true, 'remote'),
  // The HUB end of "Use on
  // <box>" — it moves ONE route's credential to ANOTHER machine, so it is the same admin + step-up
  // remote tuple as the remove row above and NOT peerControl (the human did the passkey ceremony on
  // the hub, and the peer bearer is for machine-to-machine calls). The regex is byte-identical to
  // lib/api/machines.js's registration.
  prule.regex('POST', /^\/api\/machines\/[^/]+\/models\/copy$/, 'admin', true, 'remote'),
  // …and the list it is driven by: read-only (nothing is written on either machine, no key is
  // returned — the hub's own list already strips them), so no ceremony, exactly like the skills
  // preview row above. Same regex spelling as the registration.
  prule.regex('GET', /^\/api\/machines\/[^/]+\/models\/copyable$/, 'admin', false, 'never'),
  // The REVIEW dialog's diff
  // source — the box's copy of one skill and the hub's own, read side by side. It WRITES nothing on
  // either side (mutation false) and needs no ceremony (stepUp 'never'), but it does read both
  // machines' skill trees into a response the browser renders, so it is not a plain `read` scope: the
  // same admin shape as its neighbours, minus the step-up. NOT peerControl — the peer bearer is for
  // machine-to-machine calls, and the dialog is a hub-local user act (tests/peer-control-auth.test.js
  // pins the unflagged set). The regex is byte-identical to lib/api/machines.js's registration.
  prule.regex('GET', /^\/api\/machines\/[^/]+\/skills\/preview$/, 'admin', false, 'never'),
  // The MEMBER
  // side of pairing — this machine joins a pool by redeeming the box's code. It mints nothing and
  // reads nothing back, but it adopts a shared secret and rewrites this member's roster, so it is
  // the same act as POST /api/machines: admin + step-up remote, NOT loopbackOnly, and NOT
  // peerControl (a peer holds the pool bearer already and never needs to pair over it — pinning it
  // false is what keeps tests/peer-control-auth.test.js's exact set honest).
  prule.exact('POST', '/api/machines/pair', 'admin', true, 'remote', { standbyRefused: true }), // A new pairing joins THIS machine to a pool — coordinator-owned on the standby
  // The pairing attempt READ —
  // the poll target the add-machine dialog hits while the POST above is still in flight. SAME class as
  // the POST it observes (admin, mutation true, step-up remote): the attempt id is a bearer for
  // reading phases, so it must never be reachable by a lesser caller. The snapshot carries phase names,
  // elapsed/remaining ms and the reach candidate's HOST — never a pairing code, pin, token or URL.
  prule.exact('GET', '/api/machines/pair/attempt', 'admin', true, 'remote'),
  // The cloud-box add over SSH — admin + step-up remote, never on the LAN first-contact
  // allowlist (a phone reaches it through the hub's ?machine= proxy, like every other machine write).
  prule.exact('POST', '/api/machines/ssh-add', 'admin', true, 'remote', { standbyRefused: true }), // Directory write — read-only on the standby
  // The LAN-neighbourhood READ — what this hub can
  // hear advertising `_ctm-join._tcp` right now, plus the honest discovery/backend state. Owner-only,
  // admin scope, NO step-up (a hub-local read with no secret in it, the /api/setup/network class) and
  // deliberately NOT on the LAN allowlist: lib/lan-listener.js LAN_FIRST_CONTACT_ROUTES stays at three.
  prule.exact('GET', '/api/machines/nearby', 'admin', false, 'never'),
  // The BOX side's offer mint. Admin + step-up remote for the same reason: the
  // response carries a live bearer code for one redemption, so it is a credential-minting act.
  // POST /api/machine-pairing/join is deliberately ABSENT here — server.js dispatches phase
  // 'api-cloudflare' before the auth wall (lib/api/machine-pairing.js states why), so a row would be
  // a rule the dispatcher never consults.
  prule.exact('POST', '/api/machine-pairing/offers', 'admin', true, 'remote', { standbyRefused: true }), prule.regex('POST', /^\/api\/machine-pairing\/requests\/[^/]+\/approve$/, 'admin', true, 'remote', { standbyRefused: true }), prule.regex('POST', /^\/api\/machine-pairing\/requests\/[^/]+\/deny$/, 'admin', true, 'remote', { standbyRefused: true }), prule.regex('POST', /^\/api\/machine-pairing\/requests\/[^/]+\/dismiss$/, 'admin', true, 'remote', { standbyRefused: true }), prule.exact('GET', '/api/machine-pairing/requests', 'admin', false, 'never'), prule.exact('POST', '/api/machine-pairing/join-outbound', 'admin', true, 'remote', { loopbackOnly: true }), prule.exact('GET', '/api/machine-pairing/join-outbound', 'admin', false, 'never', { loopbackOnly: true }), // Minting a pairing offer is coordinator-owned — read-only on the standby. FOLDED ON THIS LINE because the file sits on its 1500-line cap (tools/file-size-lint.js), the file's own convention. The reverse-join OWNER DECISION (approve/deny/dismiss), the owner console READ, and M's own dial-out driver. POST /api/machine-pairing/requests and its /:id/poll are deliberately ABSENT here — server.js dispatches phase 'api-cloudflare' before the auth wall (see the POST /api/machine-pairing/join note above), so a row would be a rule the dispatcher never consults; their defence is the single-use poll secret plus the store's own 5-per-10-minute source bucket. approve/deny/dismiss write a machine into the roster and hand out the pool secret, so they are the pairing-offer class: admin + mutation + step-up 'remote', NOT peerControl (a relayed peer bearer is refused) and NOT loopbackOnly (the owner's own browser reaches the coordinator through a relay origin); lib/api/machine-pairing-requests.js independently refuses any non-owner principal as 403 owner_only. The GET is the owner console read — admin, no mutation, no step-up, like GET /api/machines/nearby. join-outbound is M's own dial-out driver, loopback owner only (the same class as POST /api/machines/pair), so a relay/LAN/public caller is refused loopback_only before any handler runs. Its GET reports M's in-flight reverse-join attempt (the POST starts it with 202 pending and the compare code M shows), so the GET is the same loopbackOnly admin class as the POST beside it.
  // This machine's OWN settings (name override, favorite, hidden). A user on any
  // primary edits a REMOTE member through the ?machine= proxy, so the row must also admit the peer
  // bearer — peerControl: true. Guest/user scope is `read`/never on GET (nothing here is a secret)
  // and admin + step-up remote on POST. lib/api/machine-pool.js refuses a non-peer on the pool rows.
  prule.exact('GET', '/api/machine-self', 'read', false, 'never', { reach: 'read', peerControl: true }),
  // This machine's own
  // checkout status (channel/branch/clean + the restart guard's blocking count), read by a hub to decide
  // whether the box may be updated: read scope, no step-up, NOT loopbackOnly, non-mutating, peerControl.
  prule.exact('GET', '/api/fleet/status', 'read', false, 'never', { peerControl: true }),
  // This machine's SAFE
  // access summary — the whitelisted snapshot per registered access method, never a secret, a setup field or an
  // action descriptor. Read scope, no mutation, no step-up, NOT loopbackOnly: the paired hub reads it with the
  // peer bearer (`peerControl` below). The flag ADDS the peer bearer only — no mutation right, and a lesser token is still refused insufficient_scope.
  prule.exact('GET', '/api/access/status', 'read', false, 'never', { peerControl: true }),
  prule.exact('GET', '/api/access-methods', 'read', false, 'never', { reach: 'read', peerControl: true }), // access-methods descriptor read; reach pairs with PROXIED_ROUTES; no write here
  // The hub PUSHES
  // one fast-forward bundle for this box to apply. The most powerful write in the fleet —
  // it moves a git ref and spawns the detached apply helper — so it is `admin` + step-up 'remote',
  // exactly like every other peerControl MUTATION row (auth-stepup-matrix.test.js pins that a human
  // admin still needs a passkey for it); the paired-machine peer bearer is the intended caller.
  prule.exact('POST', '/api/fleet/bundle', 'admin', true, 'remote', { peerControl: true }),
  prule.exact('POST', '/api/machine-self', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }), // This machine's own directory/settings write — read-only on the standby
  // The
  // target-owned hub role. NO row below carries peerControl: the shared pool bearer is not an owner
  // credential and can never change a role. Owner writes and the operation/responsibility
  // reads are admin + loopbackOnly, so a LAN/reach/public caller is refused before any handler runs;
  // lib/api/hub-role.js independently refuses any non-owner principal as 403 not_owner. The GET
  // summary is an ordinary authorized read (read scope, no step-up, not loopbackOnly) and carries no
  // operations, actors or secrets.
  // The rows from
  // here to the `/move` pair are the TARGET-side rows the OWNER MACHINE CHANNEL dials
  // (lib/owner-machine-channel.js OWNER_CHANNEL_ROUTES/ALLOWED_ROUTES). They keep loopbackOnly +
  // their scope/step-up tuple and add `peerOwner: true`, the ONLY thing that lets the pool peer bearer
  // satisfy their loopback gate from a non-loopback socket — the ssh `*.localhost` forward is going
  // away, and without the flag every owner action breaks on the LAN/uplink transport.
  // `peerOwner` widens the reach ONLY for a principal that really holds the peer-control scope: a
  // device token or browser session from a non-loopback socket still gets 403 loopback_only.
  // It is deliberately NOT `peerControl` — the tuple (scope/mutation/stepUp) every other caller is
  // judged by does not move.
  prule.exact('GET', '/api/hub-role', 'read', false, 'never'),
  prule.exact('POST', '/api/hub-role/preflight', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  prule.exact('PUT', '/api/hub-role', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  prule.regex('GET', /^\/api\/hub-role\/operations\/[^/]+$/, 'admin', false, 'never', { loopbackOnly: true, peerOwner: true }),
  prule.exact('GET', '/api/machine-responsibilities', 'admin', false, 'never', { loopbackOnly: true }),
  prule.regex('PUT', /^\/api\/machine-responsibilities\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  // The coordinator
  // switch's PARTICIPANT verbs, plus the two responsibility MOVES — all dialled by the owner
  // machine channel (lib/owner-machine-channel.js OWNER_CHANNEL_ROUTES), so they carry the
  // peerOwner flag and the same owner-loopback posture as the hub-role rows above. They had NO row at
  // all: the dispatcher admitted them on the loopback blanket alone, which a
  // non-loopback pool bearer can never satisfy. The tuple is the hub-role write class (admin +
  // mutation + step-up 'remote' for a human caller; the peer-control principal cannot run a passkey
  // ceremony and is admitted by the flag), except the two READS (`capacity`, `facts`), which are
  // admin + no step-up exactly like GET /api/hub-role/operations/:id. One-shot `claim` and its
  // `claim/:id` RELEASE are written down separately, verb-bound, mirroring the closed route table.
  // NOT here: the switch's own ORCHESTRATOR rows (`POST /api/coordinator-switch/preflight`,
  // `POST /api/coordinator-switch`, `GET /api/coordinator-switch`, `DELETE /api/coordinator-switch/:id`)
  // — those are the OWNER's own browser entry points, and a peer driving them would chain a second
  // hop (H would forward to B, B to C), which the one-hop rule forbids. They are therefore left to
  // the loopback blanket (ownerPrincipal) and refuse the pool bearer.
  prule.exact('PUT', '/api/coordinator-switch/claim', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  prule.regex('DELETE', /^\/api\/coordinator-switch\/claim\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  prule.exact('PUT', '/api/coordinator-switch/fence', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  prule.exact('POST', '/api/coordinator-switch/rehome', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  prule.exact('GET', '/api/coordinator-switch/capacity', 'admin', false, 'never', { loopbackOnly: true, peerOwner: true }),
  prule.exact('GET', '/api/coordinator-switch/facts', 'admin', false, 'never', { loopbackOnly: true, peerOwner: true }),
  prule.regex('PUT', /^\/api\/machine-responsibilities\/[^/]+\/move$/, 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  // The owner's "id A is now B" door
  // — the SAME posture as the responsibility MOVE above (admin + step-up + loopbackOnly), and
  // `peerOwner` for the same reason: it is one of the TARGET-side rows the owner machine channel dials.
  prule.exact('POST', '/api/machine-identity/successor', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }),
  // The owner dashboard ORCHESTRATORS. Same admin + loopbackOnly posture; the handler resolves
  // the target's own safe channel (self / verified <name>.localhost forward / direct roster
  // URL) and refuses anything else with 403 owner_channel_required. NO peerOwner on purpose —
  // a peer driving them would chain a second hop. Only the TARGET-side rows above gain the flag.
  prule.regex('POST', /^\/api\/machines\/([^/]+)\/hub-role\/preflight$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('PUT', /^\/api\/machines\/([^/]+)\/hub-role$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('GET', /^\/api\/machines\/([^/]+)\/hub-role\/operations\/[^/]+$/, 'admin', false, 'never', { loopbackOnly: true }),
  // The owner-pinned population assignment — the four routes that persist
  // and publish the fixed coordinator bound. The SAME posture as the hub-role rows above and for the
  // same reason: the reads carry no secret but are still owner-only configuration (admin +
  // loopbackOnly), and the writes are admin + step-up remote + loopbackOnly. lib/api/hub-role.js
  // independently refuses any non-owner principal as 403 not_owner, so a LAN/reach/public caller is
  // refused before any handler runs. The two literal rows gain `peerOwner: true` (the owner
  // channel dials THEM); the `/api/machines/:id/` orchestrator pair stays unflagged for the one-hop
  // reason above.
  prule.exact('GET', '/api/population-assignment', 'admin', false, 'never', { loopbackOnly: true, peerOwner: true }),
  prule.exact('PUT', '/api/population-assignment', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true }), prule.exact('POST', '/api/population/history/rearm-transcripts', 'admin', true, 'remote', { loopbackOnly: true }), // The owner/local re-arm of THIS box's own raw-file work list — the population-assignment PUT's exact tuple (admin + step-up remote + loopbackOnly): a local maintenance WRITE the owner runs on the box that holds the transcripts, never a peer verb, so deliberately NOT `peerOwner`. FOLDED onto the line above on purpose: this file is AT its 1500-line file-size cap's edge and the file's own convention at the cap is to fold a new row onto its sibling (see the /api/pool/config and /api/debug folds).
  // The phone-auth REPLICA pair. The coordinator PULLS `export`
  // from every pool member and a coordinator switch copies it before the pivot, so the phone stays
  // signed in when the phone URL moves to the coordinator.
  //
  // Both travel the OWNER CHANNEL — lib/api/hub-role.js#forwardOwnerRoute names them
  // `phoneAuthExport`/`phoneAuthImport` — so the posture is the population-assignment pair's
  // verbatim: admin + loopbackOnly with `peerOwner`, the ONE thing that lets the pool peer bearer
  // satisfy the loopback gate from a non-loopback socket. Deliberately NOT `peerControl`: these rows
  // are not on the peer reach list, and lib/api/phone-auth.js independently refuses any non-owner
  // principal as 403 `not_owner`.
  //   `export` is a READ of SHA-256 token HASHES and passkey PUBLIC keys — no raw token, no private
  //   key, no step-up session ever leaves (lib/phone-auth-replica.js#assertBundle is the ratchet) —
  //   so it takes GET /api/population-assignment's class exactly (admin, no mutation, no step-up).
  //   `import` is a MUTATION (it writes the union into this machine's store), so it takes the PUT
  //   class: admin + step-up 'remote' for a human caller, while the paired-machine peer bearer —
  //   which cannot run a passkey ceremony — is admitted by the flag
  //   (tests/auth-stepup-matrix.test.js REVIEWED_PEER_CONTROL_WITHOUT_STEPUP carries the reason).
  // Both are REACH_NEVER (lib/auth-rules/init/03.js): a shared reach link may never read or write the
  // pool's phone sign-in, so a reach grant is refused structurally (`reach_not_allowed`).
  prule.exact('GET', '/api/phone-auth/export', 'admin', false, 'never', { loopbackOnly: true, peerOwner: true }),
  prule.exact('POST', '/api/phone-auth/import', 'admin', true, 'remote', { loopbackOnly: true, peerOwner: true, standbyRefused: true }), // (c): the phone-auth REPLICA write is coordinator-owned — read-only on the standby (the pull the standby RUNS uses in-process importPhoneAuth, never this HTTP route)
  // The owner's on-demand "Finish setup". Deliberately NOT
  // loopbackOnly — the MACHINES PAGE calls it from a browser, the same class as POST
  // /api/pool/adopt-legacy — and NOT peerControl: this is an owner action, never a peer verb. It is
  // still admin + step-up remote, and lib/api/hub-role.js independently refuses a non-owner principal
  // as 403 not_owner, so it can write only what the owner's own request already authorizes.
  prule.exact('POST', '/api/population-assignment/auto', 'admin', true, 'remote'),
  prule.regex('GET', /^\/api\/machines\/([^/]+)\/population-assignment$/, 'admin', false, 'never', { loopbackOnly: true }),
  prule.regex('PUT', /^\/api\/machines\/([^/]+)\/population-assignment$/, 'admin', true, 'remote', { loopbackOnly: true }),
  // The bounded population runtime's two rows. The
  // INTEREST row is the PEER BEARER's — scope `read` + peerControl, no step-up, NOT loopbackOnly. The
  // scope is deliberately `read`, NOT `sync`: the peer-control capability is what ADDS this route to
  // the paired machine's reach (a `sync`-scoped row would already be reachable by the peer's baseline
  // `sync` scope, so the peer-control delta — the thing the peer-control contract pins — would be
  // empty), and this caller performs no sync replication here. `peerControl` only widens the reach of
  // the peer bearer; lib/api/population.js independently requires `authenticated === true` with a
  // non-empty `req.ctmAuth.peerInstanceId`, so an ordinary read principal or the local owner — loopback
  // or not — is refused `population_peer_required` before the runtime is consulted, and no owner role
  // write is reachable through this flag. The STATUS row is an ordinary authorized read of the safe
  // runtime snapshot plus partial application-byte counters: no secret, no roster, no assignment write,
  // and nothing here can change what any machine holds.
  prule.exact('POST', '/api/population/interest', 'read', true, 'never', { peerControl: true, rateKind: 'default' }),
  prule.exact('GET', '/api/population/status', 'read', false, 'never'),
  // The narrow shared-memory-home READ-THROUGH — `POST /api/population/read`. TWO callers, and
  // no third: this box's OWN local Memda (a loopback, non-peer, authenticated principal) and — only
  // when this machine is the population PRIMARY — the paired machine's CTM over the pool peer leg.
  // Hence `read` + peerControl, no step-up, NOT loopbackOnly: a peer is a machine credential that
  // cannot run a passkey ceremony. The flag only ADDS the peer bearer to the row's normal reach, and
  // lib/api/population-read.js + lib/population-readthrough.js independently prove the caller class
  // (authenticated AND provably on-box AND non-peer, or an authenticated peer id of the strict shape
  // carrying this box's CURRENT pool secret and resolving to a known, enabled, registered pool
  // member) BEFORE any read, forward or storage dispatch. Nothing here writes: the operation
  // vocabulary is closed and the handler owns no mutation, no owner grant and no configuration
  // change.
  prule.exact('POST', '/api/population/read', 'read', false, 'never', { peerControl: true }),
  // The
  // linear history protocol's ONE wire row — `POST /api/population/history`. The caller is another
  // POOL MEMBER's CTM (a leaf uploading its own origin, or the primary feeding a replica). The row is
  // a DURABLE WRITE (it appends journal pages and advances the sender's fanout cursor), so it
  // declares the SAME class as its native siblings — `POST /api/sync/brain/v2/apply` and
  // `POST /api/sync/conversation/v2/apply` above: scope `sync`, mutating, no step-up (a machine
  // credential cannot run a passkey ceremony), NOT loopbackOnly — and NO `peerControl` flag. The
  // paired peer already holds `sync` (lib/auth-context.js resolves both the pool bearer and the env
  // peer token to {'sync','peer-control'}), so at this row the flag would add no reach at all and the
  // peer-reach delta the peer-control contract pins would stay empty; declaring `read` here so that
  // delta stayed non-empty was a SCOPE DOWNGRADE on a data mutation, not a reach decision.
  //
  // Reach is not what authorizes the write: lib/api/population-history.js INDEPENDENTLY proves the
  // caller every time — an authenticated principal with a non-empty peer instance id carrying this
  // box's CURRENT pool secret and resolving to a known, enabled, registered pool source, whose
  // population scope, assignment digest and private pin still match — refusing anyone else with
  // `population_history_peer_required` / `population_history_secret_stale` /
  // `population_history_source_unknown` before any body byte, owner op or storage dispatch.
  // Dropping the flag here does not drop that bar: the handler checks the peer-control chip itself
  // (`hasPeerControl`), so this row is reach for the same bearer the handler already requires.
  prule.exact('POST', '/api/population/history', 'sync', true, 'never'),
  // The pool routes. There is no dedicated "peer-only" rule mechanism in this
  // codebase (peerControl ADDS the peer bearer to the row's normal reach), so the roster/rotate rows
  // are declared `admin` + peerControl and the HANDLER refuses a non-peer principal with 403
  // `peer_only` (lib/api/machine-pool.js) — the same reviewer-visible pattern as the machine-self
  // rows. POST /api/pool/leave is an ordinary admin + step-up remote act.
  prule.exact('GET', '/api/pool/roster', 'admin', false, 'never', { peerControl: true }),
  prule.exact('POST', '/api/pool/roster', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }), // Roster write — read-only on the standby
  prule.exact('POST', '/api/pool/rotate', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }), // Pool secret rotation is coordinator-owned — read-only on the standby
  // The rotation PAIR.
  //
  //   GET /api/pool/rotation is the returning member's catch-up read — it presents the PREVIOUS pool
  //   secret and is handed the current one. peerControl (a machine credential is the only caller),
  //   and NOT a mutation: it changes nothing on this machine and returns the secret this machine and
  //   the caller already share. The handler refuses a non-peer principal (403 peer_only) and names an
  //   already-converged caller (409 nothing_to_do) or an expired window (403 rotation_window_expired).
  //   It is therefore the peer allowlist's second pool read, pinned in tests/peer-control-auth.test.js.
  prule.exact('GET', '/api/pool/rotation', 'admin', false, 'never', { peerControl: true }),
  //   POST /api/pool/rotate-start is the OWNER's rotation (`ctm-pool rotate`): rotate and push, with
  //   nobody removed. Admin + step-up 'remote' like every owner verb above, and deliberately NOT
  //   peerControl — a MEMBER receives rotations (POST /api/pool/rotate), it never starts one, so the
  //   handler refuses a peer principal with 403 owner_only.
  prule.exact('POST', '/api/pool/rotate-start', 'admin', true, 'remote', { standbyRefused: true }), // Owner rotation — read-only on the standby
  prule.exact('POST', '/api/pool/leave', 'admin', true, 'remote', { standbyRefused: true }), // Roster write — read-only on the standby
  // The pool-config
  // route rows. The paired machine reads this box's register snapshot (GET, read scope, no mutation,
  // no step-up) and the hub pushes a member's registers to it (PUT, respond scope, mutating, step-up
  // 'remote' — a peer bearer cannot run a passkey ceremony). Both carry `peerControl: true` for the
  // same reason their neighbours do — it ADDS the paired peer bearer to the row's otherwise ordinary
  // reach — and neither is `reach`-tagged, so a reach principal is not silently given a second way to
  // read or write this box. The two former notification-pref rows were folded into these registers
  // (the notify pref is now one pool key) and deleted.
  prule.regex('GET', /^\/api\/pool\/config$/, 'read', false, 'never', { peerControl: true }), prule.regex('PUT', /^\/api\/pool\/config$/, 'respond', true, 'remote', { peerControl: true }), prule.regex('PUT', /^\/api\/pool\/config\/[^/]+\/override$/, 'respond', true, 'remote', { peerControl: true }), prule.regex('DELETE', /^\/api\/pool\/config\/[^/]+\/override$/, 'respond', true, 'remote', { peerControl: true }), // The owner read of this machine's pool-config registers (lib/api/pool-config.js) — read scope, no mutation, no step-up, peerControl like its notify-prefs neighbours so the paired peer bearer may read it; without a row the route is 403 auth_rule_missing. FOLDED onto the line above on purpose: this file sits exactly at the 1500-line file-size ceiling, and the file's own convention at the cap is to fold a new row onto its sibling (see the /api/debug pair below). The PUT sibling rides the SAME folded line: the hub pushes a member's registers to it (respond scope, mutating, step-up 'remote' — a peer bearer cannot run a passkey ceremony), the exact tuple of the notify-prefs PUT it neighbours. The per-machine OVERRIDE pair (PUT/DELETE /api/pool/config/<key>/override) is folded onto the SAME line — the hub UI sets a member's override by forwarding with peer-control headers, so both carry the identical respond/mutating/remote tuple plus the flag (FOLDED, not new lines: the file is at its cap).
  // The
  // demand-only directory. The MEMBER row is the paired machine's, and it DURABLY UPSERTS verified
  // pool metadata, so it declares the machine-to-machine WRITE class — scope `sync`, mutating, no
  // step-up, NOT loopbackOnly — and NO `peerControl` flag: the paired peer already holds `sync`, so
  // the flag would add no reach here, and `read` on a durable upsert was a scope downgrade. Its
  // handler (lib/api/pool/directory/member) independently requires an authenticated non-empty peer
  // instance id, the peer-control chip on the evaluated principal AND the receiver's CURRENT pool
  // secret (a grace/env/read/owner principal is refused `directory_peer_required` /
  // `directory_secret_stale` before any local write). The membership it
  // carries is trusted-POOL metadata, never owner configuration, a role or an execution permission,
  // and no body field can set `enabled`/`trust`/`owner`/`reach`/`role`/`memdaUrl`. The DIRECTORY row
  // is an authorized read of bounded row metadata (id, display name, urls, already-cached freshness):
  // no secret, no configuration echo, no roster, and nothing it returns can change what a machine holds.
  //
  // The DIRECTORY row ALSO carries `peerControl`: a leaf's exact directory lookup for its
  // primary legitimately travels the pool peer leg, and without the flag the auth wall answered 403
  // `insufficient_scope` before the handler could run. The flag only ADDS the peer bearer to the row's
  // normal reach; the handler (lib/api/population-directory.js#handleDirectoryGet) INDEPENDENTLY holds
  // a PEER principal to the member route's own standard — authenticated, a non-empty authenticated peer
  // instance id, this box's CURRENT pool secret (never the rotation grace, an env token or an owner
  // credential) and a KNOWN, ENABLED, registered pool-member row — refusing `directory_peer_required` /
  // `directory_secret_stale` / `directory_source_unknown`. An ordinary LOCAL authorized read (browser,
  // CLI; loopback carries no peer-control chip) is unchanged, and an unconfigured population keeps its
  // own 409 `population_setup_required` for every caller class.
  prule.exact('POST', '/api/pool/directory/member', 'sync', true, 'never'), prule.exact('POST', '/api/pool/directory/changed', 'sync', true, 'never'), // The coordinator's ROWLESS poke — the push half of the member row it is FOLDED onto (not a new line: this file sits at its 1500-line file-size cap, where the file's own convention is to fold a row onto its sibling). Same tuple (sync / mutating / no step-up / not loopbackOnly) and no `peerControl` flag, exactly like the member row (the paired pool peer's bearer already holds `sync`, so the flag adds no reach). Its handler (lib/api/population-directory.js#handleDirectoryChangedPost) holds the member POST's own guards plus the coordinator identity (403 directory_poke_not_coordinator) and mutates nothing — it can only schedule one authenticated directory read.
  prule.exact('GET', '/api/pool/directory', 'read', false, 'never', { peerControl: true }),
  // The OWNER-readable pool
  // status. Read scope, no mutation, no step-up — the caller is the owner's own browser (loopback, or
  // the phone behind the hub) asking "what is my pool". Deliberately NOT a peerControl row: the
  // peer allowlist (tests/peer-control-auth.test.js) stays closed, so a pool/env sync bearer is refused
  // by the auth wall (403 insufficient_scope) before the handler; the handler's own `_refuseNonOwner`
  // (403 owner_only) remains as defence in depth.
  prule.exact('GET', '/api/pool/status', 'read', false, 'never'),
  // The three
  // OWNER verbs and the one TARGET row of the pool lifecycle.
  //
  //   create / adopt-legacy / reset-local are the owner's own acts on this machine — admin + step-up
  //   'remote', exactly like /api/pool/leave two rows up, and deliberately NOT peerControl: pooling
  //   the owner's other machines is the owner's decision, never one a machine credential may take on
  //   their behalf. A LOOPBACK caller (bin/ctm-pool.js) passes both requirements by construction,
  //   which is what makes the CLI a drivetool rather than a new credential.
  prule.exact('POST', '/api/pool/create', 'admin', true, 'remote', { standbyRefused: true }), // Pool lifecycle write — read-only on the standby
  prule.exact('POST', '/api/pool/adopt-legacy', 'admin', true, 'remote', { standbyRefused: true }), // Pool adoption — read-only on the standby
  prule.exact('POST', '/api/pool/reset-local', 'admin', true, 'remote', { standbyRefused: true }), prule.exact('GET', '/api/pool/replicas', 'read', false, 'never'), prule.regex('GET', /^\/api\/pool\/replica-sessions\/[^/]+\/[^/]+$/, 'read', false, 'never'), // Pool lifecycle write — read-only on the standby. Box DB copy: GET /api/pool/replicas, the replica freshness list, and the GET /api/pool/replica-sessions/:box_uuid/:session_id (a box session page from its replica) are owner/machine reads like /api/pool/status; the replica-sessions handler also refuses peers itself (folded: 1500-line cap)
  //   adopt-invite is the TARGET side of the adoption, and a PEER calls it: the adopter dials it
  //   with the ENV bearer (lib/api/machine-pool.js `_envPeerHeaders` -> forceEnv), whose resolved
  //   scopes are {sync, peer-control} — the same scopes the pool secret resolves to, so this flag
  //   adds no privilege (the equivalence argument). It is the one row this adds to the peer
  //   allowlist pinned in tests/peer-control-auth.test.js; that pin names this route. The HANDLER
  //   refuses every principal but the env token (403 env_peer_only), so a POOL member cannot use its
  //   shared secret to re-key another member — the one thing the secret would otherwise allow.
  prule.exact('POST', '/api/pool/adopt-invite', 'admin', true, 'remote', { peerControl: true, standbyRefused: true }), // Pool adoption write — read-only on the standby
  // This machine's own host
  // stats. Read scope, and deliberately NOT loopbackOnly — the pool picker on a phone reaches a
  // member through the hub's ?machine= proxy, which arrives as a non-loopback peer-control request,
  // and the payload is hardware counters, not secrets. peerControl: true is the one reach delta this
  // Added later (tests/peer-control-auth.test.js pins it).
  prule.exact('GET', '/api/host/stats', 'read', false, 'never', { reach: 'read', peerControl: true }),
  // The box's FSEvents health snapshot,
  // read by the hub over the same ?machine= peer-control leg as host stats; host diagnostics, no secrets.
  prule.exact('GET', '/api/host/fsevents-health', 'read', false, 'never', { reach: 'read', peerControl: true }), prule.exact('GET', '/api/owner-presence', 'read', false, 'never', { peerControl: true }), // The owner-presence read. Scope `read` and NON-loopbackOnly, with `peerControl: true` — the owner door (loopback, an owner session, or the phone's device token) AND a machine principal (the sync peer bearer) may read it, which is what the "ask your hub for ITS view" leg needs; a machine-principal / phone call arrives non-loopback, so loopbackOnly would refuse it. NO `reach` tag: a reach-grant principal is not a caller of this row (an untagged row already answers `reach_not_allowed`), and tests/reach-rule-coverage.test.js pins the tagged set. No secrets in the body (surface ids, kinds and ages only), and it is a read — nothing here blocks or refuses a delivery. Folded onto this line, not its own, because this file sits on its 1500-line cap (tools/file-size-lint.js).
  // The BOX-side hub-bridge
  // lane. The caller is a LOCAL box process (Memda / the agent) reaching the box CTM over loopback,
  // so both rows are `loopbackOnly` and carry NO peerControl — a paired hub must never read this
  // box's link status or drive the lane through the peer bearer; it already owns the CONTROL socket
  // this reports. `status` is a read (role + the connected hubs' display names, nothing secret);
  // `call` is admin + step-up remote like any other privileged local action. Bridge FAILURES are
  // data with HTTP 200 (lib/api/hub-bridge.js), so the row never has to express them.
  prule.exact('GET', '/api/hub-bridge/status', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/hub-bridge/call', 'admin', true, 'never', { loopbackOnly: true }),
  // The box's own
  // "hand this file to the target" route — the same local-caller tuple as /call above (loopback,
  // admin, no peerControl), because it is driven by a local box process (Memda) on behalf of a
  // session, and a paired hub must never read this box's files through the peer bearer. The write
  // itself is gated on the TARGET by the exec tier of the `fs.put` op it drives.
  prule.exact('POST', '/api/hub-bridge/put', 'admin', true, 'never', { loopbackOnly: true }),
  // The chrome-door routes the `ctm-chrome` stdio shim forwards to. The caller is a LOCAL shim process
  // on the machine that owns the Chrome, which reaches CTM over loopback and carries its own
  // per-session capability file — so all three rows are `loopbackOnly` with NO peerControl: a
  // paired hub must never reach the owner's browser through a machine credential, and `authorize()`
  // refuses every non-loopback caller with `loopback_only` before lib/api/chrome-door.js ever resolves
  // the token. The token, not this row, is the door's identity check (the row's scope is what a
  // loopback CTM principal already holds); `call` is the mutation class its /api/hub-bridge/call
  // neighbour uses because it executes an operation on the owner's Chrome, `tools` and `status` are
  // reads (a filtered tool table and the enablement verdict, neither naming a page or a secret).
  // Every door refusal is DATA with HTTP 200 except `chrome_token_invalid` (401), so the rows never
  // have to express the code set.
  prule.exact('GET', '/api/chrome-door/tools', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/chrome-door/call', 'admin', true, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/chrome-door/status', 'read', false, 'never', { loopbackOnly: true }),
  // The TARGET half of the box-to-box
  // relay — a PEER hub POSTs one relayable op for this machine to run locally
  // (lib/api/hub-bridge.js `handleRelay`). Unlike the box-side rows above this one is machine-to-
  // machine, so it carries `peerControl: true`: the peer bearer is admitted in full and skips the
  // passkey ceremony a machine credential cannot perform (lib/auth-rules.js authorize()). The tuple
  // is otherwise the neighbouring mutation class — `admin`, mutating, no step-up — and, like every
  // other `{ peerControl: true }` HTTP row, it ADDS the peer bearer without widening any other caller:
  // a user/device token still needs `admin` scope (a lesser token is refused insufficient_scope).
  prule.exact('POST', '/api/hub-bridge/relay', 'admin', true, 'never', { peerControl: true }),
  // The ON-DEMAND tool
  // path — a peer box with NO CONTROL WebSocket link to the machine that owns a session posts ONE
  // already-laid-out bridge request (lib/api/hub-bridge-demand.js) which this machine dispatches
  // through the EXISTING bridge lane, so ownership, the access decision and the audit row are
  // unchanged. It EXECUTES an operation through that lane, so it takes the SAME outer class as its
  // neighbour `POST /api/hub-bridge/relay` above — admin scope, mutating, no step-up, `peerControl`
  // — and a `read` flag would have hidden that execution capability behind a read row. The flag only
  // admits the paired machine past the wall; the handler independently requires an authenticated
  // principal with a non-empty peer instance id AND this machine's CURRENT pool secret resolving to a
  // known source, so a grace/env/read or owner principal — INCLUDING a human admin that passes the
  // outer wall — is refused `demand_peer_required`/`demand_secret_stale` before any dispatch. The op
  // set is the EXISTING registry with its existing per-op grants (no `relay.*`, no widening of the
  // executor vocabulary, reach or owner roles, and no replay), and no body field can name an actor,
  // an owner, a trust tier or a URL.
  prule.exact('POST', '/api/hub-bridge/demand', 'admin', true, 'never', { peerControl: true }),
  // The SIGNED
  // DIRECT peer route — a pool member posts ONE bridge request here and this machine runs it locally
  // through the EXISTING bridge lane (lib/api/hub-bridge-peer.js). The tuple is the relay/demand
  // class byte for byte (admin, mutating, no step-up, `peerControl`) because it EXECUTES an
  // operation through that lane; the flag only ADDS the paired-machine bearer past the wall, and the
  // handler independently demands this machine's CURRENT pool secret plus a verified Ed25519
  // signature whose keyid is a current pool member, so a user/device/owner principal — a human admin
  // that passes the outer wall included — is refused `peer_secret_stale`/`peer_sig_*` before any
  // dispatch. It refuses `relay.*` outright and never forwards, which is why the exemption covers exactly
  // this method+path (with a `Signature-Input`) from the plugin-ingress refusal.
  prule.exact('POST', '/api/hub-bridge/peer', 'admin', true, 'never', { peerControl: true }),
  // The plugin remote-op router
  // (lib/api/plugin-ops.js) — the ONE owner resolver in the fleet. Two callers reach it, and no
  // third: a LOCAL Memda forwarding an op its machine does not own (loopback, granted every scope
  // by the loopback shortcut in lib/auth-context.js, which is why nothing here mentions it), and a
  // PEER Hub CTM forwarding to a box. The peer bearer is therefore admitted in full and skips the
  // passkey ceremony a machine credential cannot perform, exactly like the /api/hub-bridge/relay row
  // above; the tuple is that row's neighbouring mutation class — `admin`, mutating, no step-up — and
  // the flag ADDS the peer bearer without widening any other caller: a user/device token still needs
  // `admin` scope, and a lesser one is refused insufficient_scope.
  prule.exact('POST', '/api/plugins/ops', 'admin', true, 'never', { peerControl: true }),
  // The
  // HUB-side access surface — grants, pending denies, the trust policy and the audit tail.
  // Every row is a USER-principal act: `admin` + step-up 'remote' and, critically, NO peerControl.
  // authorize() therefore refuses the box's peer bearer with insufficient_scope (the peer credential
  // cannot perform the passkey ceremony), which is the whole point: a box agent can never mint
  // itself a grant, and its policy can never be rewritten by the machine it governs.
  prule.exact('GET', '/api/hub-bridge/grants', 'admin', false, 'remote'),
  prule.exact('POST', '/api/hub-bridge/grants', 'admin', true, 'remote'),
  prule.exact('DELETE', '/api/hub-bridge/grants', 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/hub-bridge\/pending\/[^/]+\/deny$/, 'admin', true, 'remote'),
  // The
  // Machines page's own read of THIS machine's chrome-door enablement. It is a read like its
  // `/trust` neighbour (a typed verdict — no page, no secret), and it is USER-principal only for the
  // same reason: a box's peer bearer must never learn, or be able to present, the owner's Chrome
  // state, and it can never mint the origin-scoped grant this row's card exists to offer.
  prule.exact('GET', '/api/hub-bridge/chrome-status', 'admin', false, 'remote'),
  // The sessions of
  // ONE machine, so a browser grant can be posted against a real session instead of a bare prefix. A
  // read (`mutation: false`) and USER-principal only, exactly like its chrome-status neighbour above:
  // the box's peer bearer must never be able to enumerate the owner's session titles, and the picker
  // it feeds exists only to fill in the very grant a peer credential may not mint.
  prule.exact('GET', '/api/hub-bridge/machine-sessions', 'admin', false, 'remote'),
  prule.exact('GET', '/api/hub-bridge/trust', 'admin', false, 'remote'),
  prule.exact('PUT', '/api/hub-bridge/trust', 'admin', true, 'remote'),
  prule.exact('GET', '/api/hub-bridge/audit', 'admin', false, 'remote'),
  // Clearing the
  // access history is the same user-principal act as reading it — and, equally, NO peerControl, so the
  // machine the log describes can never erase its own record (destroying audit records must
  // itself leave a record, and never one a box can write).
  prule.exact('DELETE', '/api/hub-bridge/audit', 'admin', true, 'remote'),
  // The owner-ask inbox
  // READ (`GET /api/owner-asks`, `?scope=local` for this machine's own frame). A pure read of what is
  // already waiting on the owner — prompt labels, session labels, pending-grant and pending-question
  // summaries — so it is the ordinary `read` class, NOT admin, and it carries NO peerControl and NO
  // reach tag: a query string cannot name another machine, and the hub gets every machine's set over
  // its own authenticated CONTROL link, never by asking a box. The DECIDE route is its own row.
  // Default ON, and a machine with CTM_OWNER_ASKS=0 never registers the route, so this row is
  // unreachable there by construction.
  prule.exact('GET', '/api/owner-asks', 'read', false, 'never'),
  // The owner-ask DECIDE
  // row — the same class as the grant decide row at :905 below (scope `respond`, mutation true,
  // step-up 'remote', reach 'drive', peerControl). Two facts make that tuple the right one:
  //   * a POOL PEER reaches it, because that is the whole point: hub B decides an ask that
  //     hub A holds by forwarding it, and it must be able to (the box re-checks ownerAuthOf anyway —
  //     this row only says the peer bearer is not refused before the handler runs);
  //   * `reach: 'drive'` because a decision is an ACTION, not a read — a read-scoped reach link may
  //     look at the inbox (the GET row above) and must not answer it.
  // The handler enforces the owner gate itself (ownerAuthOf, 403 owner_required) and never forwards an
  // unauthenticated request; this row is the transport class, not the authorization.
  prule.exact('POST', '/api/owner-asks/decide', 'respond', true, 'remote', { reach: 'drive', peerControl: true }),

  // Turning on a
  // MEMBER's internet access from the hub's Machines page. Same tuple as the hub-side admin rows
  // above — USER-principal only (`admin` + step-up 'remote') and deliberately NO `peerControl`, so
  // the box's peer bearer can never drive a setup, and a box can never be talked into setting up a
  // sibling by a machine credential. The POST is a mutation (it can enroll the member and write its
  // policy/DNS record, on the MEMBER — the hub itself writes nothing); the GET is the same
  // read-only state the card polls. Both are regex rows because the member is named in the path.
  prule.regex('POST', /^\/api\/hub-bridge\/members\/[^/]+\/relay-setup$/, 'admin', true, 'remote'),
  prule.regex('GET', /^\/api\/hub-bridge\/members\/[^/]+\/relay-setup-state$/, 'admin', false, 'remote'),
  // The box-side
  // bundle ingress — the hub pushes its skills to the machine that will run a forwarded session.
  //   POST /api/agent-bundles/missing          the "what do you already hold" probe
  //   POST /api/agent-bundles/blobs            a batch of blobs in one request
  //   PUT  /api/agent-bundles/blobs/<sha256>   one content-addressed blob
  //   PUT  /api/agent-bundles/manifests/<treeHash>  the tree hash + entry list
  // All four are machine-to-machine: the caller is the paired hub's peer bearer, and the box keys
  // every bundle by the AUTHENTICATED peer identity (req.ctmAuth.peerInstanceId), never by a body
  // field — see lib/api/agent-bundles.js. `admin` + step-up 'remote' is the tuple a human admin token
  // still needs (they write files outside ~/.claude under the box's data dir), and it is exactly the
  // posture of the peer-forwarded image-draft PUT rows above; the peer bearer itself is admitted by
  // the `peerControl` flag, which authorize() evaluates in full WITHOUT the passkey step-up a machine
  // credential cannot perform (proved through real HTTP in
  // tests-integration/agent-bundles-route.test.js). Explicit rows are load-bearing: a route with no
  // rule is 403 auth_rule_missing, so these must land with the registrations in server.js.
  prule.exact('POST', '/api/agent-bundles/missing', 'admin', true, 'remote', { peerControl: true }),
  // The batch upload
  // leg. Same tuple as the per-blob row below — it writes the same store, one blob at a time, so it
  // is the same risk class, just fewer requests (the peer bucket is per-hub and shared with the live
  // relay).
  prule.exact('POST', '/api/agent-bundles/blobs', 'admin', true, 'remote', { peerControl: true }),
  prule.regex('PUT', /^\/api\/agent-bundles\/blobs\/[0-9a-f]{64}$/, 'admin', true, 'remote', { peerControl: true }),
  prule.regex('PUT', /^\/api\/agent-bundles\/manifests\/[^/]+$/, 'admin', true, 'remote', { peerControl: true }),
  // The hub's O(1) "do you already
  // hold tree T?" probe, asked before the 822-hash /missing round trip. A READ — the same tuple as the
  // inventory row below (mutation false, step-up 'never', admin scope) — and it writes nothing on the
  // box: no pointer move, no materialization, no codex-install, no GC. The regex is byte-identical to
  // its registration in lib/api/agent-bundles.js.
  prule.regex('GET', /^\/api\/agent-bundles\/have-tree\/[^/]+$/, 'admin', false, 'never', { peerControl: true }),
  // The hub's
  // feature-detect read — "which entry prefixes will you accept?" — asked BEFORE it builds a tree for
  // this box, so an older box's 404 selects the legacy path instead of a manifest it would refuse. A
  // READ, and the same tuple as the have-tree row directly above (mutation false, step-up 'never',
  // admin scope); it writes nothing on the box: no pointer move, no materialization, no GC. An
  // explicit row is load-bearing — a route with no rule is 403 auth_rule_missing.
  prule.exact('GET', '/api/agent-bundles/capabilities', 'admin', false, 'never', { peerControl: true }),
  // The
  // RETURN path of the same exchange — the hub reads what the box already holds so it can classify
  // it (never copy). A READ: `mutation: false` / step-up 'never' (like the image-draft GET row), but
  // ADMIN scope rather than `read` — it lists the box user's skill roots, and the box keys the reported
  // `base` by the AUTHENTICATED caller (req.ctmAuth.peerInstanceId), so nothing but the paired hub's
  // peer bearer (or a human admin) is meant to reach it.
  prule.exact('GET', '/api/agent-skills/inventory', 'admin', false, 'never', { peerControl: true }),
  // The BOX side of the one-skill exchange. `export` ships one item's
  // BYTES and `retire` MOVES that item aside on this box — both are machine-to-machine, keyed by
  // req.ctmAuth.peerInstanceId (lib/api/agent-bundles.js), never by a body field. `export` is a READ
  // (same tuple as the inventory row above); `retire` MOVES a folder, so it is a mutation the peer
  // performs without a passkey ceremony (reviewed in tests/auth-stepup-matrix.test.js).
  prule.exact('GET', '/api/agent-skills/export', 'admin', false, 'never', { peerControl: true }),
  prule.exact('POST', '/api/agent-skills/retire', 'admin', true, 'remote', { peerControl: true }),
  prule.exact('GET', '/api/setup/network/microsoft-dev-tunnel/probe', 'admin', false, 'never'),
  // Go-Live wizard read view: same posture as
  // GET /api/setup/network — admin scope, no step-up, remote-readable. The
  // route handler is responsible for redacting user_action secrets (device
  // codes) unless the request is local/tailnet or freshly stepped-up.
  prule.exact('GET', '/api/setup/golive', 'admin', false, 'never'),
  // Server-side adoption redesign of the Detect button (lib/setup-credential-detect.js). The route
  // no longer prints a credential: the JSON carries a fixed placeholder
  // (`DETECTED_CREDENTIAL_TOKEN`) plus `key_masked` / header NAMES, and the three setup POSTs
  // re-run detection themselves when they see that placeholder (`use_detected: true` is the
  // explicit form). Nothing secret leaves the box, so the loopbackOnly stopgap is gone and
  // this is now the same class as Memda's masked /api/models/detect-keys: admin scope, no step-up,
  // readable by a remote admin. Kept as its OWN exact row ABOVE the `detect-[^/]+` regex below
  // (which would hand it `read` instead) because getHttpAuthRule()
  // (lib/auth-rules/parts/01-rule.js) returns the FIRST row that matches in table order.
  prule.exact('GET', '/api/setup/detect-key', 'admin', false, 'never'),
  // GET /api/setup/detect-gemini-cli refreshes the Gemini CLI OAuth login and CREATES (or re-fetches) a
  // Google API key in the owner's cloud project. Its answer now carries only the placeholder and a
  // mask (the key is adopted server-side), but minting a cloud credential is an owner action: admin,
  // not the `read` the detect-[^/]+ regex below gives the other probes. Declared above that regex
  // because getHttpAuthRule() returns the first matching row.
  prule.exact('GET', '/api/setup/detect-gemini-cli', 'admin', false, 'never'),
  prule.regex('GET', /^\/api\/setup\/(?:status|test-key|detect-[^/]+|providers|embeddings|oauth-proxy\/status)$/, 'read', false, 'never'),
  // The plugin-host read surfaces are registered (lib/api/setup.js:302-303) but
  // matched by no row above — the regex's `detect-[^/]+` does not cover `detected-credentials`
  // and nothing covers `plugins`, so a non-loopback caller got 403 auth_rule_missing. Both are
  // read-only (the handler masks detector results) and never expose a raw credential.
  prule.exact('GET', '/api/setup/plugins', 'read', false, 'never'),
  prule.exact('GET', '/api/setup/detected-credentials', 'read', false, 'never'),
  prule.exact('GET', '/api/setup/list-models', 'read', false, 'never'),
  prule.exact('POST', '/api/setup/list-models', 'read', false, 'never'),
  // The
  // plugin-install surface (lib/api/setup-plugins.js). It lives under /api/setup/plugins/* and
  // NOT under /api/plugins/*, which is the plugin-owned route namespace above — a plugin named
  // `install` would otherwise collide with these rows.
  //
  // The settings READ is the same tuple as the status row above (`read`, no step-up): the response
  // is the declared schema plus current values, and a secret is reported only as `{ set: bool }`
  // (The value never leaves the 0600 file). It is an explicit exact row because the
  // /api/setup/plugins exact row above is not a prefix match.
  prule.exact('GET', '/api/setup/plugins/settings', 'read', false, 'never'),
  // Every MUTATION is admin + bootstrapLocal (step-up retired) — exactly the posture
  // of the /api/setup/* catch-all below, written explicitly so this surface keeps it even if the
  // catch-all is ever narrowed. Installing a plugin runs arbitrary code with the user's privileges
  // and the two writers edit the host config and the 0600 secret file. One row per method
  // (`regex()` binds a single method); both carry the same pattern.
  prule.regex('POST', /^\/api\/setup\/plugins\/(?:inspect|install|update|remove|enabled|settings)$/, 'admin', true, 'remote', { bootstrapLocal: true }),
  prule.regex('PUT', /^\/api\/setup\/plugins\/settings$/, 'admin', true, 'remote', { bootstrapLocal: true }),
  // Bootstrap trust-descending gate: while the auth store has
  // zero webauthn credentials, EVERY /api/setup/* mutation (including the new
  // golive step/skip/reset routes, which fall through to this catch-all) also
  // requires a local-or-tailnet request (bootstrapLocal, enforced in
  // authorize() below) — closing the window where a stolen admin token could
  // reconfigure transport before step-up is even possible. Once >=1 passkey
  // exists, this degrades to a no-op and the admin+step-up rule below applies
  // unchanged, from anywhere.
  // Step-up (ingressStepUp / remote step-up) was retired by design decision.
  prule.regex('POST', /^\/api\/setup\//, 'admin', true, 'remote', { bootstrapLocal: true }),

  // A hub reads its box's agent presence here
  // (lib/machine-registry.js keeps only the dsh boolean).
  prule.exact('GET', '/api/models/available-agents', 'read', false, 'never', { peerControl: true }),
  prule.exact('POST', '/api/models/available-agents/enabled', 'admin', true, 'remote', { rateKind: 'default' }), // agent on/off is a settings change
  prule.exact('GET', '/api/models/agent-versions', 'read', false, 'never'),
  prule.exact('GET', '/api/models/agent-versions/plan', 'read', false, 'never'),
  prule.exact('GET', '/api/models/agent-versions/upgrade-jobs', 'admin', false, 'never'),
  prule.exact('GET', '/api/models/agent-versions/upgrade-job', 'admin', false, 'never'),
  prule.exact('GET', '/api/models/agent-versions/auto-update', 'read', false, 'never'),
  prule.exact('POST', '/api/models/agent-versions/auto-update', 'admin', true, 'never', { rateKind: 'default' }),
  prule.exact('POST', '/api/models/agent-versions/check', 'read', true, 'never', { rateKind: 'default' }),
  prule.exact('POST', '/api/models/agent-versions/upgrade', 'admin', true, 'remote'),
  // The BOX answers what it
  // can serve, to the paired hub that asks with the peer bearer — a peer READ, copied from the
  // /api/agent-skills/inventory row's style (admin scope: it enumerates this machine's route rows,
  // which are configuration, not a browser surface). MUST stay ABOVE the /^\/api\/models/ catch-all
  // below: `getHttpAuthRule` returns the FIRST match, and the catch-all carries no peerControl.
  prule.exact('GET', '/api/models/availability', 'admin', false, 'never', { peerControl: true }),
  // The BOX end of "Remove from <box>" —
  // the paired hub asks THIS machine to delete its own route rows. A MUTATION, and the same tuple as
  // POST /api/agent-skills/retire: admin + step-up remote with peerControl, because the caller is the
  // hub's peer bearer (the human did the step-up on the hub route; tests/auth-stepup-matrix.test.js's
  // REVIEWED_PEER_CONTROL_WITHOUT_STEPUP carries the reason). MUST stay ABOVE the /^\/api\/models/
  // catch-all below for the same first-match reason as the availability row.
  prule.exact('POST', '/api/models/remove', 'admin', true, 'remote', { peerControl: true }),
  // The BOX end of "Use on
  // <box>" — the paired hub asks THIS machine to write ONE route the hub holds. Same tuple as the
  // remove row above and for the same reason: the caller is the hub's peer bearer (the human did the
  // step-up on the hub route; tests/auth-stepup-matrix.test.js's REVIEWED_PEER_CONTROL_WITHOUT_STEPUP
  // carries the reason). This is the one peer row whose body carries a credential — ONE route's key,
  // by the user's explicit click, never a bulk export. MUST stay ABOVE the
  // /^\/api\/models/ catch-all below for the same first-match reason as the rows above it.
  prule.exact('POST', '/api/models/import', 'admin', true, 'remote', { peerControl: true }),
  // The Delegate pane of a BOX-owned session reads the BOX's own delegate ladder, so the hub
  // asks that machine over the peer bearer. A plain peer READ — read scope, no mutation, no step-up;
  // `peerControl: true` is the only addition, exactly like the /api/models/availability row above.
  // MUST stay ABOVE the /^\/api\/models/ catch-all below: `getHttpAuthRule` returns the FIRST match,
  // and the catch-all carries no peerControl.
  prule.exact('GET', '/api/models/delegate-prefs', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('GET', '/api/models/lead-default', 'read', false, 'never', { reach: 'read', peerControl: true }), // The owner default model for a new Claude lead session (peer READ; must stay above the /^\/api\/models/ catch-all below)
  prule.exact('PUT', '/api/models/lead-default', 'admin', true, 'remote', { peerControl: true }), // The write is the model-config class (admin + remote step-up)
  prule.regex('GET', /^\/api\/models(?:\/|$)/, 'read', false, 'never'),
  // Delegate model prefs (session / per-agent default scope rows): same class as the other model-config writes.
  // The hub
  // forwards a write for a BOX-owned session to the box that owns it over the peer bearer, exactly
  // like the read row above; scope/mutation/step-up are unchanged (`peerControl` is the only addition).
  prule.exact('PUT', '/api/models/delegate-prefs', 'admin', true, 'remote', { peerControl: true }),
  prule.regex('DELETE', /^\/api\/models\/delegate-prefs\/[^/]+$/, 'admin', true, 'remote', { peerControl: true }),
  prule.exact('PUT', '/api/models/workflows', 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/models\/workflows\/[^/]+$/, 'admin', true, 'remote'),
  prule.exact('POST', '/api/models/workflows/import', 'admin', true, 'remote'),
  prule.exact('POST', '/api/models/workflow-signals', 'admin', true, 'remote'),
  prule.exact('POST', '/api/models/workflow-signals/follow-up', 'admin', true, 'remote'),
  prule.exact('POST', '/api/models/workflow-signals/model-switch', 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/models\/workflows\/[^/]+\/runs$/, 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/models\/workflow-runs\/[^/]+\/(?:abort|skip|retry|decide|rate)$/, 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/models\/workflow-suggestions\/[^/]+$/, 'admin', true, 'remote'),
  // The hub reads a BOX's sign-in truth with the peer bearer
  // before it forwards a create — a box whose Claude/Codex CLI is signed out must be refused at the
  // hub, not answered with a login prompt. `peerControl: true` is the only change: plain `read`/never.
  prule.exact('GET', '/api/providers/login-state', 'read', false, 'never', { reach: 'read', peerControl: true }),

  // The NINE machine-owned GitHub account/login routes. A GitHub connection belongs
  // to ONE execution machine and its credential never leaves that machine, so a hub (or phone)
  // reaches a member's accounts over the CTM `?machine=` peer leg — hence `peerControl: true` — and
  // the destination box alone reads its own native profile roots. The GET /accounts row is the same
  // plain metadata read as GET /api/providers/login-state (reach: 'read'). Every POST is the
  // credential-adjacent mutation class: `admin` + CSRF + step-up 'remote' for a human, exactly like
  // POST /api/providers/:id/login, while the paired-machine peer bearer (which cannot run a passkey
  // ceremony) is admitted by the flag. NO GitHub management route is reach-tagged: the live flow and
  // all seven POSTs (adopt, connect, bindings, cancel, reconnect, check, disconnect) alter this
  // machine's GLOBAL account configuration and are therefore listed in REACH_NEVER below, exactly
  // like the provider-login rows — a reach link is refused rather than silently widened.
  prule.exact('GET', '/api/memda/github/accounts', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('POST', '/api/memda/github/accounts/adopt', 'admin', true, 'remote', { peerControl: true }),
  prule.exact('POST', '/api/memda/github/accounts/connect', 'admin', true, 'remote', { peerControl: true }),
  prule.exact('POST', '/api/memda/github/bindings', 'admin', true, 'remote', { peerControl: true }),
  prule.regex('GET', /^\/api\/memda\/github\/flows\/[^/]+$/, 'read', false, 'never', { peerControl: true }),
  prule.regex('POST', /^\/api\/memda\/github\/flows\/[^/]+\/cancel$/, 'admin', true, 'remote', { peerControl: true }),
  prule.regex('POST', /^\/api\/memda\/github\/accounts\/[^/]+\/reconnect$/, 'admin', true, 'remote', { peerControl: true }),
  prule.regex('POST', /^\/api\/memda\/github\/accounts\/[^/]+\/check$/, 'admin', true, 'remote', { peerControl: true }),
  prule.regex('POST', /^\/api\/memda\/github\/accounts\/[^/]+\/disconnect$/, 'admin', true, 'remote', { peerControl: true }),

  // The TWO CTM session-SELECTOR routes.
  //
  // GET /api/sessions/github-account is the trusted, token-free binding read the Memda MCP layer
  // makes for ONE session on THIS machine: the `agent_session_id` in the query is a LOCAL execution
  // context (a CTM id or a provider thread this process resolved), never a routing hint, so the row
  // carries NO `peerControl` flag and no `reach` tag -- a hub/default account must never stand in
  // for an identity this process could not resolve (the handler answers `account_required`).
  //
  // POST /api/sessions/:id/github-account records the owner's desired selector for the NEXT
  // spawn/resume: `admin` + CSRF + step-up 'remote' for a human, exactly like the GitHub management
  // POSTs above, and `peerControl: true` because a MIRROR session's selector is written by the box
  // that OWNS the session (the hub forwards the byte-identical request through the closed
  // FORWARDED_SESSION_ROUTES set and a paired machine cannot run a passkey ceremony). Neither row is
  // reach-tagged: a shared reach link may not read or write a session's account selection, so both
  // are listed in REACH_NEVER below and a reach grant is refused structurally (`reach_not_allowed`).
  prule.exact('GET', '/api/sessions/github-account', 'read', false, 'never'),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/github-account$/, 'admin', true, 'remote', { peerControl: true }),

  // The hub's remote picker calls these three on the BOX, over the relay
  // leg, with the peer bearer — hence `peerControl: true`. Scope/step-up are unchanged: they
  // were already plain `read`/never for every other caller.
  prule.exact('GET', '/api/projects', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('GET', '/api/path-suggest', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('POST', '/api/path-status', 'read', true, 'never', { reach: 'read', peerControl: true, rateKind: 'default' }),
  prule.exact('GET', '/api/rules', 'read', false, 'never'),
  prule.exact('GET', '/api/rules/list', 'read', false, 'never'),
  prule.exact('PUT', '/api/rules', 'admin', true, 'remote'),

  // The hub's catalog read for a mirrored box session.
  prule.exact('GET', '/api/recent-sessions', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('GET', '/api/sessions/standup', 'read', false, 'never'),
  // Each owner checks its local runtime; paired hubs route reviewed cleanup to that owner.
  prule.exact('POST', '/api/sessions/cleanup/preview', 'read', false, 'never', { peerControl: true, reach: 'read' }),
  prule.exact('POST', '/api/sessions/cleanup/close', 'admin', true, 'remote', { peerControl: true, reach: 'drive' }),
  prule.exact('GET', '/api/sessions/git-status', 'read', false, 'never'),
  // The phone's
  // prompt-history read for a BOX-owned (mirror) session — the hub forwards it through the closed
  // FORWARDED_SESSION_ROUTES set (the `?id=` sibling of the Conv row below), so the box grants it to
  // the paired-machine bearer. Flag only: scope/mutation/step-up are the plain `read`/never every
  // other caller already had. Row 714's duplicate below stays as it was (this first-match row is the
  // effective one; flagging a row carries no reach of its own).
  prule.exact('GET', '/api/session/prompts', 'read', false, 'never', { peerControl: true }), prule.regex('GET', /^\/api\/prompt-provenance\/[^/]+$/, 'read', false, 'never'), // Owner provenance: a session's provenance rows, same plain read as the prompt history; no peerControl/reach (machines and links get nothing new). Same line: this file sits on its 1500-line ceiling.
  // The hub forwards a box-owned session's Conv
  // read here (lib/remote-session-forward.js), and with a box selected the Recent review reads it too
  //, so the box grants it to the peer bearer.
  prule.exact('GET', '/api/session/messages', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('GET', '/api/session/message-content', 'read', false, 'never'),
  prule.exact('GET', '/api/session/runtime-diagnostics', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/client-health/ping', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/client-health/recent', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/lifecycle', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/session-resources', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/uploads', 'read', false, 'never'),
  // The frame-receipt exit
  // counters readout -- read-only observation, exact same shape as the uploads row above.
  prule.exact('GET', '/api/diagnostics/receipt-exits', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/submissions', 'read', false, 'never'),
  prule.exact('GET', '/api/diagnostics/perf-summary', 'read', false, 'never'),
  prule.exact('POST', '/api/diagnostics/client-health', 'read', true, 'never', { rateKind: 'default' }),
  prule.exact('POST', '/api/diagnostics/test/block-main', 'write', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/diagnostics/test/pairable-origins', 'write', true, 'never', { loopbackOnly: true }),
  prule.exact('DELETE', '/api/diagnostics/test/pairable-origins', 'write', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/diagnostics/test/db-owner-wedge', 'write', true, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/session/export', 'read', false, 'never'),
  prule.exact('GET', '/api/debug/clients', 'read', false, 'never', { loopbackOnly: true }), prule.exact('POST', '/api/debug/screen-probe', 'read', true, 'never', { loopbackOnly: true }), // The live screen probe — loopback-only, read scope, same auth shape as the row above; `mutation: true` only turns on the browser-origin gate (a non-GET writer must declare it) and `loopbackOnly` keeps it out of every remote-mutation table. Appended to this line because this file sits on its 1500-line ceiling.
  prule.exact('GET', '/api/session/prompts', 'read', false, 'never'),
  // The
  // image-ref recording call is session-scoped in its path and forwarded to the box that owns a
  // MIRROR session (the draft lives there), so the row gains peerControl. Scope/mutation/step-up are
  // unchanged — respond + no step-up for every other caller. The singular /api/session/image-refs
  // row is REMOVED, not aliased; that path now falls to the /api/session/ catch-all below.
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/image-refs$/, 'respond', true, 'never', { reach: 'drive', peerControl: true }),
  prule.exact('GET', '/api/sessions/integrity', 'read', false, 'never'),
  prule.exact('GET', '/api/sessions/relink-audit', 'read', false, 'never'),
  // With a box
  // selected the Recent search runs ON that box, over the same peer leg as /api/recent-sessions
  // above. Flag only — `read`/never is what every other caller already had.
  prule.exact('GET', '/api/sessions/search', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('GET', '/api/sessions/search-status', 'read', false, 'never'),
  prule.exact('GET', '/api/sessions/analysis', 'read', false, 'never'),
  prule.exact('GET', '/api/stream/status', 'read', false, 'never'),
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/(?:diagnostics|stream|summary)$/, 'read', false, 'never'), prule.regex('GET', /^\/api\/sessions\/[^/]+\/links$/, 'read', false, 'never', { loopbackOnly: true }), // The session-links LEDGER read, lib/api/session-links.js — which sessions spawned or drove this one. Scope `read`, `mutation: false`, step-up 'never': the row names session ids, machine ids, a kind/via/count and a timestamp, never a token, prompt or path. `loopbackOnly` because the ledger is THIS machine's record of its OWN process tree (lib/peer-process.js resolves the caller pid out of /proc or lsof), so a relayed/forwarded read would be answered from the wrong box's tree; packages/shared/request-provenance.js refuses forwarded and relayed callers under the flag. Explicit rather than left to the wall's null-rule fallback (every post-wall surface has a row). Appended to this line, not a line of its own, because this file sits exactly on the 1,500-line cap (tools/file-size-lint.js rule (b)) — the same reason the /api/debug rows above share a line and lib/auth-rules/init/03.js carries the rest; there is no freeze-ledger entry to raise the cap.
  // The phone's
  // "move to Ready / restore" is forwarded to the BOX that owns a MIRROR session
  // (lib/remote-machine-catalog-forward.js forwardLifecycleRequest, beside park/wake/revive/pin
  // below), so the row admits the paired-machine bearer. Flag only — scope/mutation/step-up are
  // byte-for-byte the tuple every other caller already had.
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/attention-dismiss$/, 'respond', true, 'never', { peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/submit-prompt$/, 'respond', true, 'never'),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/interrupt$/, 'respond', true, 'remote'),
  // The box-side lifecycle verbs the
  // hub forwards verbatim for a session the BOX owns (a pin was added: the hub's HTTP lifecycle route
  // forwards all four, and a pin the box refused would surface as a bare 403). Declared explicitly (rather than flagging the
  // /^\/api\/sessions\// catch-all below, which would hand the peer bearer every unmatched session
  // POST) with the catch-all's own admin/step-up posture, plus peerControl.
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/(?:park|wake|revive|pin)$/, 'admin', true, 'remote', { reach: 'drive', peerControl: true }),
  // Where this session's provider transcripts live, read by the hub for a
  // mirrored box session. Previously had NO rule (loopback-only in practice) — the explicit read row
  // is what makes it reachable for the peer bearer; scope read / no step-up / no mutation.
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/transcripts$/, 'read', false, 'never', { peerControl: true }),
  // The three
  // terminal-history reads the hub forwards to the box for a BOX-owned (mirror) session — the paged
  // scrollback archive, the rendered rollout-history window, and the painted-row store. Previously had
  // NO rule (loopback-only in practice), so a forwarded read died on the box as a bare 403; the explicit
  // read row is what makes them reachable for the peer bearer. Scope read / no mutation / no step-up,
  // the plain read class. SINGULAR `/api/session/` — they are registered as
  // `/^\/api\/session\/([^/]+)\/(scrollback|history-window|painted-rows)$/` in lib/api/sessions.js.
  prule.regex('GET', /^\/api\/session\/[^/]+\/(?:history-window|scrollback|painted-rows)$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  // Lead-model switch: same class as the WS 'model-change' it replaces for
  // Claude/Codex tabs (admin + step-up); reading the request state is a plain read.
  // The hub forwards all four
  // lead-model calls of a MIRROR session to the box that owns it, over the same peer bearer the
  // lifecycle rows above use — so the three rows gain the flag and keep their scope/mutation/stepUp
  // exactly as they were.
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/lead-model$/, 'admin', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/lead-model\/(?:request|options)$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.regex('DELETE', /^\/api\/sessions\/[^/]+\/lead-model\/request$/, 'admin', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/workflow-(?:match|route|outcome)$/, 'respond', true, 'never'),
  // Super Agent staffing defaults:
  // the owner-set role × harness model every program-created session launches on. The write is the
  // SAME permission class as the lead-model switch above (admin + step-up); reading the current
  // defaults is a plain read. Both are hub-local (no peer relay).
  prule.exact('GET', '/api/programs/staffing', 'read', false, 'never'),
  prule.exact('PUT', '/api/programs/staffing', 'admin', true, 'remote'),
  // The program store's two doors.
  // The board is a plain read of program state. The report POST is a mutation and carries the same
  // runtime-bearer requirement as /api/sessions/delegate (the handler enforces it); `respond` is the
  // scope the worker-lifecycle verbs already use, and stepUp:'remote' keeps a NON-loopback caller
  // behind a passkey while the local Memda (loopback) is unaffected. Hub-local — the
  // box→hub relay leg is a later change.
  prule.regex('GET', /^\/api\/programs\/[^/]+\/board$/, 'read', false, 'never'),
  prule.exact('POST', '/api/programs/lanes/report', 'respond', true, 'remote'),
  // The rulings —
  // capture a ruling and withdraw one. Both are mutations of program state spoken BY the
  // session's caller, so they carry exactly the report row's class (scope `respond`, mutation true,
  // stepUp 'remote'), and the handlers enforce the same runtime bearer.
  prule.regex('POST', /^\/api\/programs\/[^/]+\/rulings$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/programs\/rulings\/[^/]+\/revoke$/, 'respond', true, 'remote'),
  // The owner's grants. The
  // bearer doors take the rulings' class verbatim (scope `respond`, mutation true, stepUp 'remote')
  // and enforce the same runtime bearer in the handler. The owner card/approve/deny rows keep the
  // same CLASS on purpose — the owner check's refusal is NOT this table's job: it is decided in the handler from
  // fetch metadata plus the card nonce, so a runtime-bearer caller (which this table would otherwise
  // admit) still gets 403 owner_auth_required. Scoping these rows to the owner would need a caller
  // kind the table cannot express, and a table-wide denial would lock the owner out too.
  prule.regex('POST', /^\/api\/programs\/[^/]+\/grants$/, 'respond', true, 'remote'),
  prule.regex('GET', /^\/api\/programs\/grants\/[^/]+\/check$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/programs\/grants\/[^/]+\/(?:consume|revoke)$/, 'respond', true, 'remote'),
  // The owner's
  // card/approve/deny rows are the THREE routes the hub FORWARDS for a box-owned EM (the pending row
  // is below). Flag + reach are the pairing/coverage metas' requirements and nothing else changes: a
  // pool peer reaches the row (lib/remote-session-forward.js mints `x-ctm-owner-assert` there), and a
  // reach link may drive the decision — the row's tuple (respond / mutation / step-up remote) is
  // otherwise what every other caller is still evaluated against, and the owner check's refusal stays the
  // handler's (ownerAuthOf). The consume/revoke pair keeps its own unflagged, untagged row above:
  // those two are runtime-bearer doors, never owner-card doors.
  prule.regex('POST', /^\/api\/programs\/grants\/[^/]+\/(?:approve|deny)$/, 'respond', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('GET', /^\/api\/programs\/grants\/[^/]+\/card$/, 'respond', true, 'remote', { reach: 'read', peerControl: true }),
  // The owner's PENDING-card list
  // takes the card row's class but for step-up — scope `respond`, mutation true, reach read +
  // peerControl. Like the card/approve/deny rows, the owner check's refusal is decided in the handler (ownerAuthOf:
  // same-origin fetch metadata or a non-loopback device credential), never here — a runtime-bearer
  // caller this table admits still gets 403 owner_auth_required.
  // stepUp 'never' (incident, phone audit): this is a READ the paired phone polls
  // every 10 s, and a stale step-up cookie was answering it `403 step_up_required`; the passkey belongs
  // on the ACTION, so the approve/deny row above keeps its own step-up row.
  prule.regex('GET', /^\/api\/programs\/grants\/pending$/, 'respond', true, 'never', { reach: 'read', peerControl: true }),
  // OSS audit (every post-wall surface has an explicit row): the EM's owner-question
  // routes. They landed with no row, so the wall's
  // null-rule fallback made them loopback-only; these rows write that policy down, they do not widen
  // it. The three runtime-bearer doors (open, close, the caller's own list) take the grant doors'
  // class above (respond / mutation / step-up remote) for the writes and a plain read for `mine`; the
  // owner's all-sessions list stays a loopback read. Opening the owner list to a remote device (the
  // grants/pending class: reach read + peerControl) is a separate change.
  prule.exact('GET', '/api/owner-questions/mine', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/owner-questions', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/owner-questions', 'respond', true, 'remote', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/owner-questions\/[^/]+\/close$/, 'respond', true, 'remote', { loopbackOnly: true }),
  // the lane door. It creates a session, but the permission class is the report/ruling class verbatim
  // (scope `respond`, mutation true, stepUp 'remote'): the caller is an EM session speaking for itself
  // behind the runtime bearer, exactly like `program_report`, and the handler's own EM check
  // (program_members → not_em) is what authorises the create — not this table, which cannot express
  // "is the EM of THIS program". The requested machine is local-only in v1 (a later relay), which
  // is why the row carries no peerControl flag.
  prule.regex('POST', /^\/api\/programs\/[^/]+\/lanes$/, 'respond', true, 'remote'),
  // The lane SUGGESTION door — the per-program `charter.max_lanes`, made
  // changeable after start. Same class as the lane door above verbatim (scope `respond`, mutation true,
  // stepUp 'remote'): the caller is a program session speaking for itself behind the runtime bearer,
  // and the handler's own check (the program's EM, or the owner through lib/program/owner-auth.js) is
  // what authorises the write — this table cannot express "is the EM of THIS program".
  prule.regex('PUT', /^\/api\/programs\/[^/]+\/lane-suggestion$/, 'respond', true, 'remote'),
  // The four Memda-facing
  // doors. Same permission class as the report/ruling/lane rows verbatim (scope `respond`, mutation
  // true, stepUp 'remote'): the caller is a program session speaking for itself behind the runtime
  // bearer, and the handler's own membership check (program_members → not_em / already_member) is
  // what authorises the write — not this table, which cannot express "is the EM of THIS program".
  prule.exact('POST', '/api/programs', 'respond', true, 'remote'),
  // program_board with no program_id: the caller's OWN program, resolved server-side from
  // program_members — a plain read, like the :id/board row beside it.
  prule.exact('GET', '/api/programs/mine/board', 'read', false, 'never'),
  // `resume` takes the lane rows' class
  // verbatim — the caller is a program session speaking for itself behind the runtime bearer, and the
  // handler's own membership check (program_members → not_em) is what authorises the wake.
  prule.regex('POST', /^\/api\/programs\/lanes\/[^/]+\/(?:message|end|model|resume)$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/programs\/[^/]+\/adopt$/, 'respond', true, 'remote'),
  // The program-scoped
  // "resume the EM" door. It is the OWNER's, from the program head — the exact twin of
  // `POST /api/sessions/cleanup/close` above (`'admin', true, 'remote', { peerControl: true, reach:
  // 'drive' }`): an admin mutation a hub proxies to the box that OWNS the program, admitted on that box
  // through the paired-machine bearer (`peerControl`) and reachable from a phone/remote browser as a
  // drive-class action. No EM identity rides it (the box resolves the EM from its own programs row), so
  // it carries no `respond` scope and no runtime bearer.
  prule.regex('POST', /^\/api\/programs\/[^/]+\/em\/resume$/, 'admin', true, 'remote', { peerControl: true, reach: 'drive' }),
  // The
  // program batch. Hand-in and the EM's early close take the lane rows' class verbatim (scope
  // `respond`, mutation true, stepUp 'remote') — the caller is a program session speaking for itself
  // behind the runtime bearer, and the handler's own membership check (lane TL / program EM) is what
  // authorises the write. The batch read is a plain `read` like the board row beside it (the handler
  // still requires the caller to be a member of that program).
  prule.regex('POST', /^\/api\/programs\/lanes\/[^/]+\/handin$/, 'respond', true, 'remote'),
  // The session
  // ask/reply surface, plus the lane release. Same class as the program rows above verbatim
  // (mutations scope `respond` + mutation true + stepUp 'remote', reads plain `read`) — every handler
  // enforces the runtime bearer itself, and what authorises a write is the row/ask the handler checks
  // (from/to session identity), never this table, which cannot express "only the ask's target may
  // reply". The release row rides the lane rows' class because it IS one (EM only, one lane.message).
  prule.exact('POST', '/api/session-asks', 'respond', true, 'remote'),
  prule.exact('GET', '/api/session-asks', 'read', false, 'never'),
  prule.regex('POST', /^\/api\/session-asks\/[^/]+\/reply$/, 'respond', true, 'remote'),
  prule.regex('GET', /^\/api\/session-asks\/[^/]+\/wait$/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/programs\/lanes\/[^/]+\/release$/, 'respond', true, 'remote'),
  // The /sa watch list's
  // two rows on the caller's OWN program. The EM-only rule and the owner-words consent check are the
  // handlers' (lib/program/watch.js), so the table takes the program rows' class verbatim.
  prule.exact('POST', '/api/programs/mine/watches', 'respond', true, 'remote'),
  prule.regex('DELETE', /^\/api\/programs\/mine\/watches\/[^/]+$/, 'respond', true, 'remote'),
  // The EM's lane answer and lane approval
  // on the caller's OWN program: the program rows' class verbatim. Both handlers require the CTM
  // runtime bearer even from loopback, and the program membership check is the handlers'.
  prule.exact('POST', '/api/programs/mine/lane-answer', 'respond', true, 'remote'),
  prule.exact('POST', '/api/programs/mine/lane-approval', 'respond', true, 'remote'),
  prule.exact('POST', '/api/programs/mine/lane-hub-access', 'respond', true, 'remote'), // hub-access door: the lane-approval class verbatim
  prule.exact('POST', '/api/programs/mine/followups', 'respond', true, 'remote'), // follow-up door: the lane-answer class verbatim
  // The EM's KEY door — ONE keystroke
  // into a lane of the caller's own program. It takes the lane-approval row's class VERBATIM (the
  // route table's own rule: "same auth rule as lane-approval"): the handler requires the CTM runtime
  // bearer even from loopback, and the EM-and-no-other-program check is the door's (lib/program/
  // lane-decision-doors.js#laneKey, `not_em_of_program`).
  prule.exact('POST', '/api/programs/mine/lane-key', 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/programs\/[^/]+\/batch\/close$/, 'respond', true, 'remote'),
  prule.regex('GET', /^\/api\/programs\/[^/]+\/batch$/, 'read', false, 'never'),
  prule.exact('POST', '/api/sessions/ai-search', 'read', false, 'never'),
  prule.exact('POST', '/api/sessions/analyze', 'read', true, 'never', { rateKind: 'default' }),
  prule.exact('POST', '/api/sessions/resume', 'create', true, 'remote'),
  // The dead adopted
  // host's "Resume N sessions" control. Same class as the resume POST beside it — it starts PTYs.
  prule.exact('POST', '/api/sessions/resume-deferred', 'create', true, 'remote'),
  prule.exact('POST', '/api/sessions/attach', 'create', true, 'remote'),
  prule.exact('POST', '/api/sessions/repoint', 'admin', true, 'remote'),
  // A
  // BOX-owned session's rename is forwarded to the box's own route on the peer bearer, so the box
  // row must declare the flag (scope/mutation/step-up unchanged for every other caller).
  prule.exact('POST', '/api/sessions/rename', 'respond', true, 'never', { reach: 'drive', peerControl: true }),
  // POST /api/session/star had NO row and fell to the singular catch-all below
  // (regex('POST', /^\/api\/session\//, 'admin', true, 'remote')). It is declared explicitly — with
  // that catch-all's own admin/step-up posture plus the flag — because a BOX-owned session's star is
  // forwarded to the box's own route on the peer bearer. The catch-all itself stays unflagged.
  prule.exact('POST', '/api/session/star', 'admin', true, 'remote', { reach: 'drive', peerControl: true }),
  // The sidebar's "Clear N finished" retires a BOX-owned lead's finished
  // workers on the box that holds those worker_sessions rows, and the native clear cutoff writes the
  // box's own runtime. Unlike the per-session forwards above, the retire row is a COLLECTION route
  // whose ids arrive in the BODY (lib/api/sessions.js forwards it keyed on the parsed body via
  // remoteMachineCatalog.forwardWorkersRetireRequest) — hence its presence here without a
  // FORWARDED_SESSION_ROUTES member in lib/remote-session-forward.js. Flag only: scope/mutation/
  // step-up are unchanged for every other caller.
  prule.exact('POST', '/api/sessions/workers/retire', 'respond', true, 'never', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/native-subagents\/clear$/, 'respond', true, 'never', { reach: 'drive', peerControl: true }),
  // The session-group HTTP API
  // (lib/api/session-groups.js, spliced into this `sessions` group by
  // lib/api/sessions/parts/02-functions.js). "Auth is the same token gate as
  // /api/sessions/rename" — so the five writes below take the rename row's class
  // (`respond` / mutation / stepUp 'never') and skip none of its token gate. Unlike rename they do
  // NOT carry `peerControl`: a request naming another machine is not forwarded over peer-control HTTP
  // — cross-machine group sync rides the program peer-op transport instead. They keep the
  // `reach: 'drive'` tag, so a phone/remote browser may manage groups exactly as it may rename. The
  // read copies the sibling session-list route the client re-fetches on the group broadcast
  // (`GET /api/recent-sessions`), and the close copies the one HTTP route that retires sessions
  // (`POST /api/sessions/cleanup/close`, lib/api/session-cleanup.js) because a group close kills
  // sessions.
  prule.exact('GET', '/api/session-groups', 'read', false, 'never', { reach: 'read' }),
  prule.exact('POST', '/api/session-groups', 'respond', true, 'never', { reach: 'drive' }),
  prule.exact('POST', '/api/session-groups/leave', 'respond', true, 'never', { reach: 'drive' }),
  prule.regex('PUT', /^\/api\/session-groups\/([^/]+)$/, 'respond', true, 'never', { reach: 'drive' }),
  prule.regex('DELETE', /^\/api\/session-groups\/([^/]+)$/, 'respond', true, 'never', { reach: 'drive' }),
  prule.regex('POST', /^\/api\/session-groups\/([^/]+)\/members$/, 'respond', true, 'never', { reach: 'drive' }),
  // Copy of `POST /api/sessions/cleanup/close` (init/02.js, the session kill/close HTTP row):
  // admin + mutation + stepUp 'remote' (+ the `reach: 'drive'` tag). A group close kills every local
  // live member, so it takes the close route's class, not rename's weaker one.
  prule.regex('POST', /^\/api\/session-groups\/([^/]+)\/close$/, 'admin', true, 'remote', { reach: 'drive' }),
  // usage-ledger read model: the session usage page and its raw call page are
  // plain reads of <dataDir>/usage.db. POST /api/usage/backfill starts a local, idempotent
  // re-ingest of transcripts already on this host — it writes only CTM's own usage.db, sends
  // nothing off the host, and a duplicate request coalesces with the run in progress — so it
  // carries admin scope and skips step-up (reviewed in tests/auth-stepup-matrix.test.js).
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/usage(?:\/calls)?$/, 'read', false, 'never'),
  prule.exact('POST', '/api/usage/backfill', 'admin', true, 'never'),
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/best-of$/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/sessions\/[^/]+\/best-of$/, 'create', true, 'remote'),
  prule.regex('GET', /^\/api\/best-of\/[^/]+$/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/best-of\/[^/]+\/refresh$/, 'read', true, 'never', { rateKind: 'default' }),
  prule.regex('POST', /^\/api\/best-of\/[^/]+\/pick$/, 'respond', true, 'never'),
  // Step-up for an instance update over an ingress listener was retired by design decision.
  prule.exact('POST', '/api/instance/update/apply', 'admin', true, 'remote'),
  // A full migration pack — the instance manifest plus, with
  // `?include_db=1`, a redacted whole-DB snapshot — is the single most complete description of the
  // box this API can hand out. It is an admin read, but a REMOTE caller must step up (fresh passkey)
  // first; a loopback caller is step-up-fresh by construction (resolveStepUpToken's hard expiry plus
  // packages/shared/request-provenance.js `isLoopbackRequest`), so the owner's local tooling is unaffected.
  prule.exact('GET', '/api/instance/migrate/export', 'admin', false, 'remote'),
  prule.exact('POST', '/api/instance/migrate/import', 'admin', true, 'remote'),
  // The hub forwards
  // a sign-in to the BOX that must run it, over the peer bearer — so both POSTs also declare
  // `peerControl: true`. Scope/mutation/step-up are unchanged: a peer is still evaluated as
  // `admin` + remote step-up, and every non-peer caller sees exactly what it saw before.
  prule.regex('POST', /^\/api\/providers\/[^/]+\/login$/, 'admin', true, 'remote', { peerControl: true }),
  // The code-return route is the /login twin — a write on the box
  // (one PTY frame into the flow's own tab), so the same admin scope and the same remote
  // step-up ceremony as starting a sign-in.
  prule.regex('POST', /^\/api\/providers\/[^/]+\/login\/code$/, 'admin', true, 'remote', { peerControl: true }),
  prule.exact('GET', '/api/sync/outbox', 'sync', false, 'never'),
  prule.exact('GET', '/api/sync/manifest', 'sync', false, 'never'),
  prule.exact('POST', '/api/sync/outbox/ack', 'sync', true, 'never'),
  prule.exact('POST', '/api/sync/apply', 'sync', true, 'never'),
  prule.exact('POST', '/api/sync/purge', 'sync', true, 'never'),
  prule.exact('POST', '/api/sync/resync', 'sync', true, 'never'),
  // The box-side v2 brain
  // replica front routes (lib/api/memory-sync-routes.js). The hub dials a member's CTM with the pool
  // credential (scopes sync + peer-control, lib/auth-context.js) and the member forwards to its own
  // loopback Memda. Scope `sync`, no step-up — the same machine-to-machine class as the /api/sync/*
  // rows above, and like them NOT peerControl-flagged (sync scope already authorizes the hub). MUST stay ABOVE the /^\/api\/sync\// catch-alls (there is no generic
  // /api/sync/ catch-all today, but the four literals are declared here, next to their siblings).
  prule.exact('GET', '/api/sync/brain/v2/vector', 'sync', false, 'never'),
  prule.exact('POST', '/api/sync/brain/v2/changes', 'sync', true, 'never'),
  prule.exact('POST', '/api/sync/brain/v2/apply', 'sync', true, 'never'),
  prule.exact('GET', '/api/sync/brain/v2/digest', 'sync', false, 'never'),
  // The JOIN family. The hub
  // ships its consistent snapshot to a member that has never taken its origin, in 4 MiB chunks the
  // member CTM assembles on its own disk. Same machine-to-machine class as the four rows above —
  // scope `sync`, no step-up, NOT peerControl-flagged — so the same pool credential the hub already
  // dials `/api/sync/brain/v2/*` with carries it. The two POSTs are reviewed in
  // tests/auth-stepup-matrix.test.js alongside their brain/v2 siblings.
  prule.exact('POST', '/api/sync/brain/v2/join/chunk', 'sync', true, 'never'),
  prule.exact('GET', '/api/sync/brain/v2/join/transfer', 'sync', false, 'never'),
  prule.exact('POST', '/api/sync/brain/v2/join/import', 'sync', true, 'never'),
  prule.exact('GET', '/api/sync/brain/v2/join/status', 'sync', false, 'never'),
  // The conversation-history
  // feed (lib/api/conversation-sync-routes.js). Unlike the brain/v2 family these are served by CTM
  // itself — transcription history lives in task-manager.db, so there is no Memda hop — but they
  // are the same machine-to-machine class: scope `sync`, no step-up, NOT peerControl-flagged, so
  // the pool credential the hub already dials `/api/sync/brain/v2/*` with carries them. The POSTs
  // are reviewed in tests/auth-stepup-matrix.test.js alongside their brain/v2 siblings.
  prule.exact('GET', '/api/sync/conversation/v2/vector', 'sync', false, 'never'),
  prule.exact('POST', '/api/sync/conversation/v2/changes', 'sync', true, 'never'),
  prule.exact('POST', '/api/sync/conversation/v2/apply', 'sync', true, 'never'),
  prule.regex('POST', /^\/api\/sync\/handoff\/[^/]+\/(?:offer|accept|cancel)$/, 'admin', true, 'remote'),
  prule.exact('POST', '/api/instance/funnel/toggle', 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/sessions\//, 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/session\//, 'admin', true, 'remote'),
  prule.exact('DELETE', '/api/session', 'admin', true, 'remote'),

  // The hub forwards a
  // single-session context read (and a pool search) to the member that OWNS the session,
  // over the same peer-bearer leg as every row above — so those two GETs admit the peer bearer.
  // `health` reports THIS machine's own tables and is deliberately NOT flagged: the combined regex
  // is SPLIT, not widened. Scope/mutation/step-up are unchanged for every other caller.
  prule.regex('GET', /^\/api\/ctm\/session-memory\/(?:search|context)$/, 'read', false, 'never', { peerControl: true }),
  prule.exact('GET', '/api/ctm/session-memory/health', 'read', false, 'never'),
  // The injection ledger's
  // two READ routes (lib/api/agent-memory-injections.js). Both are this machine's own Memda reading the
  // turn text the ledger row names, so they carry NO `peerControl` and are `loopbackOnly`: the turn
  // route returns prompt and reply text, which no device token or peer may read. Scope `read`, no
  // step-up.
  prule.exact('GET', '/api/agent-memory/injections', 'read', false, 'never', { loopbackOnly: true }),
  prule.regex('GET', /^\/api\/agent-memory\/injections\/[^/]+\/turn$/, 'read', false, 'never', { loopbackOnly: true }),
  prule.regex('GET', /^\/api\/sessions\/[^/]+\/messages\/range$/, 'read', false, 'never'),
  prule.exact('POST', '/api/ctm/session-memory/context-pack', 'read', false, 'never'),
  // Conversation change feed: subscriber reads
  // plus the ACK — read scope, never a step-up (the ACK is idempotent bookkeeping).
  prule.regex('GET', /^\/api\/ctm\/conversation\/(?:changes|items)$/, 'read', false, 'never'),
  prule.exact('POST', '/api/ctm/conversation/changes/ack', 'read', true, 'never', { rateKind: 'default' }),
  prule.regex('POST', /^\/api\/ctm\/session-memory\/(?:message-index\/backfill|rebuild-message-index)$/, 'admin', true, 'remote'),

  prule.exact('GET', '/api/health', 'read', false, 'never'),
  prule.exact('GET', '/api/services/status', 'read', false, 'never'),
  // This row is
  // lib/peer-identity.js verifyOriginIdentity's IDENTITY PROBE (PROBE_PATH) — the pool bearer carries
  // it from EVERY ingress, the relay/phone listener included — so it must carry `peerControl: true` or
  // the probe answers 403 insufficient_scope and a relay-only member never proves the coordinator
  // alias. Flag only: the route is local, read-only, never forwards, and gains NO `reach` tag, so a
  // shared reach link is still refused `reach_not_allowed`. Sibling `read`+`peerControl` rows
  // above (worker-transcript/messages, machine-self, fleet/status, access/status) carry the same flag.
  prule.exact('GET', '/api/instance/manifest', 'read', false, 'never', { peerControl: true }),
  prule.exact('GET', '/api/instance/sync-status', 'read', false, 'never'),
  prule.exact('GET', '/api/instance/hosted-readiness', 'read', false, 'never'),
  prule.exact('GET', '/api/instance/workspace-bindings', 'read', false, 'never'),
  prule.exact('GET', '/api/instance/local-edge/status', 'read', false, 'never'),
  prule.exact('GET', '/api/instance/security-status', 'read', false, 'never'),
  prule.exact('GET', '/api/instance/deployment-plan', 'read', false, 'never'),
  prule.exact('GET', '/api/instance/update-gate', 'read', false, 'never'),
  prule.exact('GET', '/api/terminal/remote-ux', 'read', false, 'never'),
  prule.regex('GET', /^\/api\/approver\/(?:status|debug\/)/, 'read', false, 'never'),
  prule.exact('GET', '/api/app/version', 'read', false, 'never'),
  prule.exact('GET', '/api/updates/check', 'read', false, 'never'),
  prule.regex('POST', /^\/api\/updates\//, 'admin', true, 'remote'),
  // Service-control step-up was retired by design decision: the row's
  // ordinary scope/stepUp tuple stands and no fresh step-up is demanded of an ingress caller.
  prule.exact('POST', '/api/restart/ctm', 'admin', true, 'never'),
  prule.regex('POST', /^\/api\/(?:restart|start|stop)\//, 'admin', true, 'remote'),

  // Memda self-healing repair. CTM-local (no-hyphen path) so they are NOT caught
  // by the /api/memda/* daemon proxy — the supervisor lives in CTM and the daemon
  // may be down. start/dismiss spawn or cancel a full-auto repair agent, so they
  // require the same admin + step-up posture as service control.
  prule.exact('GET', '/api/memda/repair/status', 'read', false, 'never'),
  prule.exact('POST', '/api/memda/repair/start', 'admin', true, 'remote'),
  prule.exact('POST', '/api/memda/repair/dismiss', 'admin', true, 'remote'),

  prule.exact('GET', '/api/hooks', 'read', false, 'never'),
  prule.regex('POST', /^\/api\/hooks(?:\/|$)/, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/hooks\//, 'admin', true, 'remote'),
  prule.regex('GET', /^\/api\/otel\/(?:status|plan-install)$/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/otel\//, 'admin', true, 'remote'),

  prule.exact('GET', '/api/workspaces', 'read', false, 'never'),
  prule.regex('POST', /^\/api\/workspaces(?:\/|$)/, 'admin', true, 'remote'),
  prule.regex('PUT', /^\/api\/workspaces\//, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/workspaces\//, 'admin', true, 'remote'),

  // Worktree LIST + CREATE are called on the box by the hub with the peer
  // bearer, so both rows declare peerControl. Their scope/step-up are untouched.
  // `reach: 'read'` is a
  // COVERAGE alignment, NOT part of the incident's forward path — the hub→box call travels the peer
  // leg above (parts/01-rule.js:127), never the reach transport. Same class as its siblings
  // (/api/projects :818, /api/path-suggest :819, /api/path-status :820, /api/recent-sessions :826 —
  // and this family's own create-job poll :1231), all `reach: 'read', peerControl: true`: a plain
  // local read of paths and branch names, never a credential or owner configuration, so it is not a
  // REACH_NEVER row. Declared because every PROXIED_ROUTES row must carry a reach class.
  prule.exact('GET', '/api/worktrees', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.exact('POST', '/api/worktrees/create', 'create', true, 'remote', { reach: 'drive', peerControl: true }),
  // Amendment: an async create on the box returns a BOX job id, so the hub's progress poll
  // and its cancel are proxied there too (lib/remote-machine-proxy.js) — same posture, plus the flag.
  prule.regex('GET', /^\/api\/worktrees\/create-jobs\/[a-zA-Z0-9_-]+(?:-[a-zA-Z0-9_-]+)*$/, 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.regex('POST', /^\/api\/worktrees\/create-jobs\/[a-zA-Z0-9_-]+(?:-[a-zA-Z0-9_-]+)*\/cancel$/, 'admin', true, 'remote', { reach: 'drive', peerControl: true }),
  prule.regex('POST', /^\/api\/worktrees\//, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/worktrees\//, 'admin', true, 'remote'),

  // The
  // landing-queue surface. All three rows are LOOPBACK-ONLY, deliberately — the landing queue is
  // per-repository state on THIS host reachable only by a local child process (`bin/land.js`), so
  // there is no remote or hub leg to serve, and `{ loopbackOnly: true }` is the strictest posture
  // available (authorize() answers 403 `loopback_only` for every non-loopback caller regardless of
  // scope). Reading the queue is a plain read; `run` starts the local runner and `submit` enqueues
  // this session's branch, so both are `write`. Step-up is unreachable on a loopback caller
  // (authorize() only demands it for non-loopback requests), so 'never' is the honest column.
  prule.exact('GET', '/api/landing/status', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/landing/run', 'write', true, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/landing/submit', 'write', true, 'never', { loopbackOnly: true }),
  // The direct merge path. Same
  // loopback-only posture as the three rows above (the caller is a local `bin/land.js` child, in the
  // session's own env, and there is no hub leg to serve), and `write`. What authorizes the MERGE is
  // not this rule but a separate attestation, server-side — the row only says who may
  // reach the door at all.
  prule.exact('POST', '/api/landing/owner-merge', 'write', true, 'never', { loopbackOnly: true }),

  // The PE
  // "Search conversations" list and its single-conversation view are read on the BOX that owns the
  // rows, over the same `?machine=` + peer-bearer leg as /api/recent-sessions (:471) and
  // /api/sessions/search (:510) — hence `peerControl: true` and nothing else: scope/step-up are
  // exactly what the broad `/api/conversations` read regex below gives every other caller. Declared
  // here, BEFORE that regex, so the peer flag is on the row the matcher returns first. The `:id`
  // shape is the spelling api-prompts.js matches (`/^\/api\/conversations\/[a-f0-9-]+$/`).
  prule.exact('GET', '/api/conversations', 'read', false, 'never', { reach: 'read', peerControl: true }),
  prule.regex('GET', /^\/api\/conversations\/[a-f0-9-]+$/, 'read', false, 'never', { reach: 'read', peerControl: true }),

  prule.regex('GET', /^\/api\/(?:prompts?|folders|images|chains|permissions|conversations|templates|session-prompts|settings|screenshot|hotkey|backups|tool-permissions|auto-approvals|approval-rules|approval-decisions|approval-escalations|approval\/blocklist|hooks\/status|queues|queue-linked-prompts|queue-draft|harvest|autocomplete|palette|ghost-complete|similar|patterns|copilot|prompt-quality|prompt-executions|prompt-execution-(?:pairs|sessions)|frequent-questions|session-trajectory|skills\/(?:autocomplete|resolve-intent))(?:\/|$)/, 'read', false, 'never'),
  prule.exact('GET', '/api/runtime/approvals', 'read', false, 'never'),
  prule.exact('GET', '/api/runtime/registry', 'read', false, 'never'),
  prule.exact('GET', '/api/runtime/context', 'read', false, 'never'),
  prule.exact('GET', '/api/runtime/lineage', 'read', false, 'never'),
  prule.exact('POST', '/api/runtime/dev/approvals', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/runtime/dev/events', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/prompts/ai-search', 'read', false, 'never'),
  prule.exact('POST', '/api/patterns/detect', 'read', false, 'never'),
  prule.exact('POST', '/api/prompt-context', 'read', false, 'never'),
  prule.exact('POST', '/api/queues', 'respond', true, 'never'),
  prule.regex('POST', /^\/api\/queues\/[^/]+\/next$/, 'respond', true, 'never'),
  prule.regex('PUT', /^\/api\/queue-draft\/[^/]+$/, 'respond', true, 'never'),
  prule.regex('POST', /^\/api\/copilot\/(?:suggest|chat)$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/approval-decisions\/\d+\/resolve$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/runtime\/approvals\/[^/]+\/resolve$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/prompt-executions\/\d+\/outcome$/, 'respond', true, 'remote'),
  prule.regex('POST', /^\/api\/(?:prompts?|folders|images|chains|permissions|conversations|templates|settings|screenshot|hotkey|backups|tool-permissions|auto-approvals|approval-rules|approval-escalations|approval\/blocklist|hooks\/status|queues|queue-linked-prompts|queue-draft|harvest|patterns|lifecycle|effectiveness)(?:\/|$)/, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/(?:prompts?|folders|images|chains|backups|tool-permissions|auto-approvals|approval-rules|queues|queue-draft)(?:\/|$)/, 'admin', true, 'remote'),

  // The ONE write surface for the
  // executable / trust-bearing settings keys (ADMIN_SETTING_KEYS in lib/settings-key-policy.js —
  // lib/api/admin-settings.js). Step-up (`stepUp: 'remote'` / `ingressStepUp`) was retired by
  // design decision, so a caller holding `admin` works with no ceremony from anywhere.
  //
  // It is placed ABOVE the generic PUT regex (the `settings` catch-all just below) even though that
  // regex does not itself claim an /api/admin/ path, so `getHttpAuthRule`'s first-hit scan reaches
  // this row first for any future widening of that alternation.
  prule.regex('PUT', /^\/api\/admin\/settings\/[^/]+$/, 'admin', true, 'remote'),
  // The READ-ONLY half of
  // that surface — the candidates the one-time owner card offers (lib/api/repo-trust-card.js, rendered
  // by public/js/setup-repo-trust-card.js). Same admin scope as the write row above, reading only: a
  // GET, `mutation:false`, no step-up and no ingress step-up, because a request that changes nothing
  // needs no ceremony and the card never writes `repo_trust_enforce` (only the owner's own separate
  // act does, through the PUT row above).
  prule.regex('GET', /^\/api\/admin\/repo-trust\/candidates$/, 'admin', false, 'never'),
  // PUT /api/hooks/status writes ctm_status_hooks (an admin key: its commands run through the hook
  // executor), so it carries the same write policy as the admin route.
  prule.regex('PUT', /^\/api\/hooks\/status$/, 'admin', true, 'remote'),
  prule.regex('PUT', /^\/api\/(?:prompts?|folders|images|chains|settings|hooks\/status)(?:\/|$)/, 'admin', true, 'remote'),

  prule.regex('GET', /^\/api\/prompts(?:\/|$)/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/prompts(?:\/|$)/, 'admin', true, 'remote'),
  prule.regex('PUT', /^\/api\/prompts(?:\/|$)/, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/prompts(?:\/|$)/, 'admin', true, 'remote'),

  // Cross-box document review: the forwarded review keys only.
  // Flag only — scope, mutation and step-up are byte-for-byte the catch-all rows below for every other caller.
  prule.regex('GET', /^\/api\/reviews(?:\/(?:documents|document|diff|diff-stat|base-info|file-lines|file-resolve|file-raw|text|source|commits|commit-log|branch|tracked-projects|file|tree|file-preview-scope|file-preview-resource\/[a-f0-9]{32}\/.+|\d+|\d+\/compose))?$/, 'read', false, 'never', { peerControl: true }),
  prule.regex('POST', /^\/api\/reviews(?:\/(?:document-review|verify-commits|refresh|\d+\/comments))?$/, 'respond', true, 'remote', { peerControl: true }),
  prule.regex('PUT', /^\/api\/reviews\/(?:file|\d+)$/, 'respond', true, 'remote', { peerControl: true }),
  prule.regex('DELETE', /^\/api\/reviews\/\d+$/, 'admin', true, 'remote', { peerControl: true }),
  prule.regex('PUT', /^\/api\/review-comments\/\d+$/, 'respond', true, 'remote', { peerControl: true }),
  prule.regex('DELETE', /^\/api\/review-comments\/\d+$/, 'respond', true, 'remote', { peerControl: true }),

  prule.regex('PUT', /^\/api\/review-comments\//, 'respond', true, 'remote'),
  prule.regex('DELETE', /^\/api\/review-comments\//, 'respond', true, 'remote'),
  prule.regex('GET', /^\/api\/reviews?(?:\/|$)/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/reviews?(?:\/|$)/, 'respond', true, 'remote'),
  prule.regex('PUT', /^\/api\/reviews?(?:\/|$)/, 'respond', true, 'remote'),
  prule.regex('DELETE', /^\/api\/reviews?(?:\/|$)/, 'admin', true, 'remote'),

  prule.regex('GET', /^\/api\/feedback(?:\/|$)/, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/feedback(?:\/|$)/, 'respond', true, 'remote'),
  prule.regex('PUT', /^\/api\/feedback(?:\/|$)/, 'respond', true, 'remote'),
  prule.regex('DELETE', /^\/api\/feedback(?:\/|$)/, 'admin', true, 'remote'),

  prule.exact('GET', '/api/storage/conversation-migration/status', 'read', false, 'never'),
  // Backup retention setting: reading the
  // window is a read; changing it alters what the next backup deletes, so it is an admin write.
  prule.exact('GET', '/api/storage/backup-retention', 'read', false, 'never'),
  prule.exact('PUT', '/api/storage/backup-retention', 'admin', true, 'remote'),
  prule.exact('GET', '/api/memda/memories/search', 'read', false, 'never'),
  prule.exact('GET', '/api/memda/prompt-purge/legacy-migration', 'admin', false, 'remote'),
  prule.exact('POST', '/api/memda/prompt-purge/legacy-migration-intents', 'admin', true, 'remote'),
  prule.exact('POST', '/api/memda/prompt-purge/legacy-migration', 'admin', true, 'remote'),
  prule.regex('GET', /^\/api\/memda\/conversations\/[^/]+\/prompts\/[^/]+\/purge-readiness$/, 'admin', false, 'remote'),
  // Memda's on-box surfaces are never a remote route. /internal/ hands out stored provider keys
  // (the proxy feed and the provider export) and runs brain ops; /sync/v2/ moves brain rows. CTM's
  // own callers reach them directly through lib/memda-client.js, never through this proxy, so a
  // remote caller is refused here, above the generic GET row, as well as at Memda's loopback gate.
  prule.regex('GET', /^\/api\/memda\/(?:internal|sync\/v2)(?:\/|$)/, 'admin', false, 'never', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/memda\/(?:internal|sync\/v2)(?:\/|$)/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('PUT', /^\/api\/memda\/(?:internal|sync\/v2)(?:\/|$)/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('PATCH', /^\/api\/memda\/(?:internal|sync\/v2)(?:\/|$)/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/memda\/(?:internal|sync\/v2)(?:\/|$)/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('GET', /^\/api\/memda\//, 'read', false, 'never'),
  prule.regex('POST', /^\/api\/memda\/conversations\/[^/]+\/prompts\/[^/]+\/purge-intents$/, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/memda\/conversations\/[^/]+\/prompts\/[^/]+$/, 'admin', true, 'remote'),
  prule.exact('POST', '/api/memda/chat', 'respond', true, 'remote'),
  prule.exact('POST', '/api/memda/background/completion', 'respond', true, 'remote'),
  // The legacy /api/memda/tasks* routes are GONE (http/tasks-api.js was
  // deleted, and the task stop/run-now/logs routes with it). Their replacements
  // are the jobs routes, authorized the same way the tasks routes were:
  //   POST   /api/memda/jobs            — 'create' (was POST /api/memda/tasks)
  //   POST   /api/memda/jobs/:id/run    — 'respond' (was POST /api/memda/tasks/:id/stop)
  //   PATCH  /api/memda/jobs/:id        — 'admin' (NEW: the enable toggle the
  //                                        Jobs view PATCHes; there is no generic
  //                                        PATCH rule for /api/memda/, so without
  //                                        this the toggle fell through to
  //                                        auth_rule_missing → 403)
  // GET /api/memda/jobs* and DELETE /api/memda/jobs/:id keep falling through to
  // the generic /^\/api\/memda\// read/admin rules below — exactly what the tasks
  // GET/DELETE routes did.
  prule.exact('POST', '/api/memda/jobs', 'create', true, 'remote'),
  prule.regex('POST', /^\/api\/memda\/jobs\/[^/]+\/run$/, 'respond', true, 'remote'),
  prule.regex('PATCH', /^\/api\/memda\/jobs\/[^/]+$/, 'admin', true, 'remote'),
  prule.regex('POST', /^\/api\/memda\//, 'admin', true, 'remote'),
  prule.regex('PUT', /^\/api\/memda\//, 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/memda\//, 'admin', true, 'remote'),

  // The reach-grant ADMIN surface. These four live on H
  // and are reached from H's own UI — a reach principal never gets past them: none is tagged, and
  // `authorize()`'s reach branch refuses every untagged row with 403 `reach_not_allowed`.
  // The two GRANT rows therefore keep the ordinary owner/step-up tuple (create is a mutation and
  // demands a fresh step-up; the list is a plain admin read) — no `reach` tag means no reach leg,
  // which is exactly the point. `hello` is the ONE new reach-facing row: the probe a reaching
  // machine may run over a link, read-only, never a mutation.
  prule.exact('GET', '/api/reach/grants', 'admin', false, 'never'),
  prule.exact('POST', '/api/reach/grants', 'admin', true, 'remote'),
  prule.regex('DELETE', /^\/api\/reach\/grants\/[^/]+$/, 'admin', true, 'remote'),
  prule.exact('GET', '/api/reach/hello', 'read', false, 'never', { reach: 'read' }),

  // Reverse reach, path M: B's link surface.
  //   POST   — written by H over the POOL PEER leg (path M's step 3), so it is `peerControl: true`;
  //            it is deliberately NOT reach-tagged, so a reach principal is refused with
  //            `reach_not_allowed` and a link can never be created THROUGH another link.
  //            The handler additionally requires `auth.source === 'machine-pool'` and
  //            `auth.peerInstanceId === body.grantorInstanceId`.
  //   GET    — B's own UI (a plain admin read on B's loopback/tailnet ingress).
  //   DELETE — B's own UI "Forget".
  // The ATTACH path (`/api/reach/attach`) has NO row here and needs none: it is a WebSocket upgrade
  // answered by lib/reach-links.js in server.js's `_handleWebSocketUpgrade` before any WS routing, so
  // it never reaches the auth wall.
  prule.exact('POST', '/api/reach/links', 'admin', true, 'never', { peerControl: true }), prule.exact('POST', '/api/pool/replica/v1/begin', 'admin', true, 'never', { peerControl: true }), prule.exact('POST', '/api/pool/replica/v1/groups', 'admin', true, 'never', { peerControl: true }), prule.exact('POST', '/api/pool/replica/v1/pages', 'admin', true, 'never', { peerControl: true }), prule.exact('POST', '/api/pool/replica/v1/commit', 'admin', true, 'never', { peerControl: true }), // The coordinator's four replica RECEIVE routes (lib/api/box-replica.js) — the box half of the pass. Same tuple as the `POST /api/reach/links` row beside them (`admin` + mutation + no step-up + `peerControl: true`), because the caller is the SAME principal: an outbound pool member presenting its member credential, proved by the SIGNATURE over the request (lib/auth-context.js `_isSignedReplicaRoute` keeps the refusal off it exactly as `_isSignedLinkAnnounceRoute` does for the announce). NO browser/owner path — lib/api/box-replica.js independently requires `auth.source === 'machine-pool'`. FOLDED onto this line, not four new ones, because this file sits on its 1,500-line cap (tools/file-size-lint.js rule (b); no freeze-ledger entry to raise it), the file's own convention at the cap.
  prule.exact('GET', '/api/reach/links', 'admin', false, 'never'),
  prule.regex('DELETE', /^\/api\/reach\/links\/[^/]+$/, 'admin', true, 'remote'),

  // Reverse reach path C: the ONE-TIME CODE, for the two machines that share no
  // pool at all.
  //   POST /api/reach/offers — B (the machine being reached) shows a code. The response carries a
  //   live single-use credential for one redemption, so it is the same act as the box offer mint
  //   above: admin + step-up remote. NOT reach-tagged, so it is unreachable THROUGH a link.
  // POST /api/reach/join is deliberately ABSENT here, for the reason given for
  // POST /api/machine-pairing/join above: server.js dispatches phase 'api-cloudflare' before the auth
  // wall (lib/api/reach.js's header states why — the joining machine holds no credential of this box
  // yet, the code in the body is the proof), so a row would be a rule the dispatcher never consults.
  prule.exact('POST', '/api/reach/offers', 'admin', true, 'remote'),

  // Follow-up: the fifteen routes api-prompts.js#handlePromptApi serves that were previously
  // UNRULED (a null rule). The auth wall's null-rule fallback (lib/auth-rules/parts/01-rule.js
  // `authorize`: `if (!rule) return {403 auth_rule_missing}`) admits a loopback caller and refuses
  // every remote caller — fail-closed, but IMPLICIT. These rows make the policy explicit.
  //
  // Declared LAST, under every catch-all, because `getHttpAuthRule` returns the FIRST match: each of
  // the fifteen was measured to resolve to `null` against every earlier row, so this block can be
  // neither shadowed by a broader row nor shadow one (the only rows it can match are these exact
  // shapes, which api-prompts.js itself dispatches and no other row claims).
  //
  // Every row is `loopbackOnly`, so the policy is today's, made explicit: a loopback caller is
  // admitted and every remote caller is refused (403 loopback_only instead of auth_rule_missing).
  // None of these is used by the phone or a paired machine; opening one remotely is a separate,
  // reviewed change. WRITES are `admin` + mutation (the browser-origin gate applies to them);
  // READS are `read`, no mutation. The regex shapes mirror
  // api-prompts.js's own matchers byte-for-byte (`\d+` for the numeric ids, `[^/]+` for
  // /api/memda-draft/<key>) and are deliberately no wider.
  prule.exact('GET', '/api/claude-desktop/forks', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('POST', '/api/claude-desktop/convert', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/permissions\/rules\/\d+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/templates\/\d+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('GET', '/api/resource-links', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/resource-views', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('GET', '/api/storage/locations', 'read', false, 'never', { loopbackOnly: true }),
  prule.exact('PUT', '/api/storage/backup-dirs', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/storage/migration/preview', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/storage/migration/apply', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/queue-linked-prompts\/\d+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('GET', /^\/api\/memda-draft\/[^/]+$/, 'read', false, 'never', { loopbackOnly: true }),
  prule.regex('PUT', /^\/api\/memda-draft\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/memda-draft\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),
  prule.regex('DELETE', /^\/api\/memda-draft\/[^/]+$/, 'admin', true, 'remote', { loopbackOnly: true }),

  // the brand-window surface — open, close, read. Opening a window WIDENS the set of peer brands this
  // node accepts (`acceptedBrandsFor`) for a bounded period, so it is an owner act on the
  // owner's OWN machine and nothing else may reach it. All three rows are `loopbackOnly`, the posture
  // the storage-migration rows above already carry for the same reason: a phone, a relay, a reach
  // grant (a reach request is never loopback), a LAN/tailnet caller and the shared pool bearer are all
  // refused `loopback_only` before any handler runs. The two writes are `admin` + `mutation: true`
  // (the browser-origin gate and the mutation rate bucket apply) with step-up `remote`, the same tuple
  // those migration rows use; the step-up never bites the owner's loopback caller the row has already
  // admitted. The GET is a plain node-local read (`read`, no mutation, no step-up), like
  // GET /api/storage/locations. Deliberately NOT `peerControl`/`peerOwner`: no paired machine and no
  // peer bearer opens or closes this node's window, and a future window's surface must not either.
  prule.exact('POST', '/api/brand-window/open', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('POST', '/api/brand-window/close', 'admin', true, 'remote', { loopbackOnly: true }),
  prule.exact('GET', '/api/brand-window', 'read', false, 'never', { loopbackOnly: true }),
  prule.regex('POST', /^\/api\/programs\/grants\/[^/]+\/queue$/, 'respond', true, 'never', { reach: 'drive' }), prule.exact('GET', '/api/programs/grants/queued', 'respond', true, 'never', { reach: 'read' }), // The TWO hub-LOCAL grant-queue rows — the owner's "hold this decision while my machine restarts" write and its read — DELIBERATELY on one line, because this literal sits one line under the 1,500-line cap (tools/file-size-lint.js rule (b); no freeze-ledger entry to raise it). Both take the `pending` row's class verbatim (`respond`, mutation true — its csrf/origin-check then matches every other owner-grant read), reach-tagged (`drive`/`read`) so the paired phone may queue and poll, and WITHOUT `peerControl`: the routes are never forwarded (lib/api/programs/init/01.js registers them outside FORWARDED_SESSION_ROUTES).
]);