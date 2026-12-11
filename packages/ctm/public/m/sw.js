'use strict';

const CACHE_NAME = 'ctm-mobile-shell-__CTM_MOBILE_ASSET__';
function isOwnedMobileCache(name) {
  return typeof name === 'string' && name.startsWith('ctm-mobile-shell-');
}

// Precache the URL the page fetched (`?v=__CTM_MOBILE_ASSET__`), so install
// revalidates (304) the same HTTP-cache entry instead of re-downloading an unversioned twin.
// The allowlist, eligibility, and the canonical offline key stay path-based.
const SHELL_ASSETS = [
  '/m/',
  '/m/index.html',
  '/m/claim.html',
  '/m/app.css?v=__CTM_MOBILE_ASSET__',
  // The phone's notice foundation and the
  // 60 px session header — index.html links it right after app.css, so the offline shell carries it.
  '/m/session-chrome.css?v=__CTM_MOBILE_ASSET__',
  // The compact landscape layout — index.html links it
  // right after app.css, so the offline shell carries it too.
  '/m/landscape.css?v=__CTM_MOBILE_ASSET__',
  '/m/app.js?v=__CTM_MOBILE_ASSET__',
  '/js/terminal/clean-copy.js?v=__CTM_MOBILE_ASSET__', '/m/live-tail-copy.js?v=__CTM_MOBILE_ASSET__', // terminal-copy-oneline
  // The PhonePrompt model and the ONE prompt card. Index.html loads
  // phone-prompt.js before prompt-card.js, and the offline shell has to carry both — app.js reads
  // window.CTMPhonePrompt / window.CTMPromptCard at boot, so an offline phone would boot without them.
  '/js/core/phone-prompt.js?v=__CTM_MOBILE_ASSET__',
  // Prompt-card.js's inline-row renderer + mount pass, split out of the card (whose
  // 1500-line cap had no room for the new `‹ Back` control). index.html loads it before prompt-card.js.
  '/m/prompt-card-screen.js?v=__CTM_MOBILE_ASSET__',
  // The card's geometry-borrow state machine, split out of prompt-card.js under
  // its 1500-line cap. index.html loads it before prompt-card.js, so the offline shell carries it too.
  '/m/prompt-card-geometry.js?v=__CTM_MOBILE_ASSET__',
  // The pinned foot + the "every tap answers"
  // feedback, split out of prompt-card.js under its 1500-line cap. index.html loads it before
  // prompt-card.js, so the offline shell carries it too.
  '/m/prompt-card-feedback.js?v=__CTM_MOBILE_ASSET__',
  '/m/prompt-card.js?v=__CTM_MOBILE_ASSET__',
  // The ONE trigger state machine — index.html
  // loads it right after prompt-card.js, so an offline phone boots with it too.
  '/m/prompt-card-triggers.js?v=__CTM_MOBILE_ASSET__',
  '/m/more.js',
  // The shared model/route
  // matcher /js/model-search.js — the phone page loads it before /m/model-sheet.js, so the cached
  // shell must carry it too or an offline phone's model sheet would boot without its search.
  '/js/model-search.js?v=__CTM_MOBILE_ASSET__',
  '/m/model-sheet.js?v=__CTM_MOBILE_ASSET__',
  '/m/detail-fold.js?v=__CTM_MOBILE_ASSET__',
  '/m/overlay-navigation.js?v=__CTM_MOBILE_ASSET__',
  '/m/reconnect-policy.js?v=__CTM_MOBILE_ASSET__',
  '/m/phone-presence.js?v=__CTM_MOBILE_ASSET__',
  // The transcript window/freshness module app.js installs at load, so an
  // offline phone boots with its return-path revalidation wired.
  '/m/transcript-freshness.js?v=__CTM_MOBILE_ASSET__',
  '/m/principal-access.js?v=__CTM_MOBILE_ASSET__',
  // The unreachable notice must render on an offline boot too — the state it
  // describes is exactly the one where the phone has no network.
  '/m/reachability-notice.js?v=__CTM_MOBILE_ASSET__',
  '/m/session-unreachable.js?v=__CTM_MOBILE_ASSET__',
  '/m/transcript-retry.js?v=__CTM_MOBILE_ASSET__', // app.js reads its factory and helpers at load, so an offline boot needs it cached
  '/m/phone-blocked-state.js?v=__CTM_MOBILE_ASSET__', // app.js reads its vocabulary at load, so an offline boot needs it cached
  // The instance-change decision and its re-pair card must render on an offline
  // boot too — the state it describes is reached through a socket the phone may only re-open later.
  '/m/instance-change.js?v=__CTM_MOBILE_ASSET__',
  // The phone's one-line service-health banner must draw on an offline boot
  // too — the state it describes is exactly the one the phone reaches with no network.
  '/m/memda-health.js?v=__CTM_MOBILE_ASSET__',
  // The notice foundation and the header path
  // split — index.html loads it before /m/wake-status.js and /m/app.js, so an offline boot needs it.
  '/m/session-chrome.js?v=__CTM_MOBILE_ASSET__',
  // The phone's wake
  // record, its failure test and the computer-naming words live in their own module so /m/app.js keeps
  // its frozen size ceiling; the banner they draw must also render on an offline boot.
  '/m/wake-status.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/link-delay-view.js?v=__CTM_MOBILE_ASSET__', '/m/relay-link-status.js?v=__CTM_MOBILE_ASSET__',
  // Step-up ceremony removed: no step-up module rides the cached shell.
  // The inbox's two own modules, precached on the same reasoning: the offline boot that renders the
  // inbox needs the CSS it injects, its older derived-grant fallback and the sentence its
  // notification carries.
  '/js/core/owner-asks-inbox-style.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/owner-asks-external.js?v=__CTM_MOBILE_ASSET__', '/js/core/owner-asks-inbox-dismiss.js?v=__CTM_MOBILE_ASSET__', '/js/core/notice-dismiss.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/owner-asks-outcome.js?v=__CTM_MOBILE_ASSET__',
  // The answered/settled read, the
  // deterministic question txnId and the 1500 ms answered linger, split out of owner-asks-cards.js (which
  // sits on its 1500-line cap). Preceded by owner-asks-outcome.js and read by owner-asks-cards.js, so the
  // offline boot that draws a settled card needs it too.
  '/js/core/owner-asks-answered.js?v=__CTM_MOBILE_ASSET__',
  // The `permission` kind's card, with its "Open on <machine>" / "Check again" action row. index.html
  // loads it IMMEDIATELY BEFORE owner-asks-cards.js, so its top-level function declarations are page
  // globals when the card renderer resolves them at eval time — the offline boot needs it too.
  '/js/core/owner-asks-permission-card.js?v=__CTM_MOBILE_ASSET__',
  // The card renderer + reply row, split out of owner-asks-outcome.js.
  '/js/core/owner-waiting-rule.js?v=__CTM_MOBILE_ASSET__', '/js/core/owner-asks-cards.js?v=__CTM_MOBILE_ASSET__', // the ONE owner-waiting rule, read by owner-asks-cards.js
  // The phone's grant-slot mount — the same core
  // module the desktop loads. index.html reads it as a page global between owner-asks-cards.js and
  // /m/owner-asks.js, so the offline boot carries it too.
  '/js/core/owner-ask-grant-card.js?v=__CTM_MOBILE_ASSET__',
  // The seen-receipt reporter the inbox/phone mount reads at call time — the same
  // module the desktop loads, precached so the offline boot's receipts are the online ones.
  '/js/core/owner-asks-seen.js?v=__CTM_MOBILE_ASSET__',
  // The per-browser durable hide the Dismiss button writes and the render filters on —
  // precached so an offline boot's Dismiss still hides (the write is local, so no network is needed).
  '/js/core/owner-asks-hidden.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/owner-asks-inbox.js?v=__CTM_MOBILE_ASSET__', // the phone inbox renders on an offline boot too
  // public/m/index.html loads the
  // owner-presence beat right after the inbox, so the cached shell must carry it too or an offline boot
  // would run without the presence reporter.
  '/js/core/owner-presence-beat.js?v=__CTM_MOBILE_ASSET__',
  '/m/owner-asks.js?v=__CTM_MOBILE_ASSET__',
  '/m/principal-ui-policy.js?v=__CTM_MOBILE_ASSET__',
  // The outcome-code registry + the phone's state machine over it — an offline
  // boot must classify a send's outcome exactly as the online one does (loaded before command-outcome-policy.js).
  '/js/core/remote-outcome-codes.js?v=__CTM_MOBILE_ASSET__',
  '/m/send-outcome.js?v=__CTM_MOBILE_ASSET__',
  // The phone's refusal sentences — an offline boot
  // must explain a refused reply exactly as the online one does (loaded before app.js).
  '/js/send-refusal-copy.js?v=__CTM_MOBILE_ASSET__',
  // The pending-echo rules (dangling-token strip + the
  // supersede test) — an offline boot must decide whether a "Sent from phone" echo is still live the same way.
  '/m/pending-echo.js?v=__CTM_MOBILE_ASSET__',
  '/m/command-outcome-policy.js?v=__CTM_MOBILE_ASSET__',
  // The update-notice sheet must work on an offline boot.
  '/m/update-notice.js?v=__CTM_MOBILE_ASSET__',
  '/js/restart-banner-policy.js?v=__CTM_MOBILE_ASSET__',
  // The cached shell must be able to fail over to another pool member with no
  // network, so the failover module and the two machine-pool files ride the precache allowlist.
  '/js/machine-pool-hub-bridge.js?v=__CTM_MOBILE_ASSET__',
  '/js/machine-pool-shared.js?v=__CTM_MOBILE_ASSET__',
  // The phone's Pool settings section renders through this module,
  // so an offline boot that has the shell must have it too (loaded right after machine-pool-shared.js
  // in public/m/index.html).
  '/js/pool-config-shared.js?v=__CTM_MOBILE_ASSET__',
  // The phone Machines page's
  // "Shared configuration" section — the fetch/write controller plus the section module public/m/index.html
  // loads right after pool-config-shared.js. They ride the cached shell for the same reason it does: an
  // offline phone must still render the Machines page. The cache version needs no manual bump — CACHE_NAME
  // above keys on __CTM_MOBILE_ASSET__, which lib/api/static.js:360 rewrites from the served bytes'
  // identity (lib/static-live-reload.js:87-101), so editing this file already rolls the cache.
  '/js/pool-config-controller.js?v=__CTM_MOBILE_ASSET__',
  '/js/machines-shared-config-section.js?v=__CTM_MOBILE_ASSET__',
  // The machine-access presenters + pairing copy live in their own module (loaded right
  // after the pool module), and the polish they need rides its own stylesheet — both are precached for
  // the same reason the pool module is: an offline phone must still render the Machines page.
  '/js/machine-access-shared.js?v=__CTM_MOBILE_ASSET__',
  // The shared "Access methods"
  // group — the pure view, the controller and the mount. index.html loads the trio right after
  // machine-access-shared.js and before /m/machines.js, so the offline boot renders the same rows.
  '/js/access-methods-view.js?v=__CTM_MOBILE_ASSET__',
  '/js/access-methods-controller.js?v=__CTM_MOBILE_ASSET__',
  '/js/access-methods-mount.js?v=__CTM_MOBILE_ASSET__',
  // The phone-origin fleet fact, split out of machine-access-shared.js at its 1500-line cap —
  // public/m/index.html loads it immediately after that module, so an offline boot needs it too.
  '/js/machine-phone-origin.js?v=__CTM_MOBILE_ASSET__',
  // The ONE "Join a pool" flow both shells
  // run rides the cached shell too, right after the dialog markup it drives.
  '/js/machine-join-pool.js?v=__CTM_MOBILE_ASSET__',
  // The phone-URL readiness surface rides the cached shell too — the phone card's
  // "can take over the phone URL" line must render offline, right after the two files above it loads.
  '/js/phone-url-readiness-view.js?v=__CTM_MOBILE_ASSET__',
  '/js/machines-view-model.js?v=__CTM_MOBILE_ASSET__',
  // The view model's coordinator-switch half (split out of machines-view-model.js) — the phone
  // banner and panel cannot render offline without it, so it rides the cached shell right after the
  // view model, exactly as public/m/index.html loads it.
  '/js/machines-switch-view.js?v=__CTM_MOBILE_ASSET__',
  // The view model's box-DB copy half (split out of machines-view-model.js) — the phone card's
  // "copy as of" lines cannot render offline without it, so it rides the cached shell right after the
  // switch half, exactly as public/m/index.html loads it.
  '/js/machines-replicas-view.js?v=__CTM_MOBILE_ASSET__',
  // The view model's card HTML builders (split out of machines-view-model.js) — the phone
  // card cannot render offline without them, so they ride the cached shell right after the view model.
  '/js/machines-card-html.js?v=__CTM_MOBILE_ASSET__',
  // machine-rename lane: the ONE name-box commit seam, cached
  // right after the card HTML that renders the input it guards, exactly as public/m/index.html loads it.
  '/js/machines-name-edit.js?v=__CTM_MOBILE_ASSET__',
  '/js/fleet-settings-view.js?v=__CTM_MOBILE_ASSET__',
  // Multiple hubs: the Hub role/readiness presenter + controller ride the cached shell too, so
  // an offline phone still renders every machine card's role section and the setup toolbar.
  '/js/machine-hub-presenter.js?v=__CTM_MOBILE_ASSET__',
  // The presenter's coordinator-switch words (split out of machine-hub-presenter.js) — the phone
  // card's switch line and coordinator button come from here, so they ride the cached shell too.
  '/js/machine-hub-switch-words.js?v=__CTM_MOBILE_ASSET__',
  '/js/machine-hub-controls.js?v=__CTM_MOBILE_ASSET__',
  '/m/pool-failover.js?v=__CTM_MOBILE_ASSET__',
  '/m/machines.js?v=__CTM_MOBILE_ASSET__',
  // The phone section's first-paint lifecycle module (render + one initial load).
  '/m/machine-surface-lifecycle.js?v=__CTM_MOBILE_ASSET__',
  '/m/outbox-persistence.js?v=__CTM_MOBILE_ASSET__',
  '/js/private-state-scope.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-state-runtime.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-cache.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-api.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-health-actions.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-worktree-actions.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-history-skill-actions.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-queue-actions.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-push-actions.js?v=__CTM_MOBILE_ASSET__',
  '/m/private-terminal-choice-actions.js?v=__CTM_MOBILE_ASSET__',
  // The two retired per-surface renderers are gone — the ONE component
  // (public/m/prompt-card.js, already listed above) draws every surface, so the offline shell no longer
  // has to carry either of them. The actions module above stays (the mount pass still posts through it).
  '/m/session-pins.js?v=__CTM_MOBILE_ASSET__',
  // The phone's ONE title renderer lives inside session-row.js (no separate file),
  // so this row carries it and nothing else is needed for an offline boot.
  '/m/session-row.js?v=__CTM_MOBILE_ASSET__',
  // The phone's group-action sheet — the only door to a group write on a phone
  // (no drag), so the offline shell has to carry it exactly as public/m/index.html loads it.
  '/m/session-groups.js?v=__CTM_MOBILE_ASSET__',
  // The phone's program-collapse state and box filter are read on the first
  // paint of the list, so an offline boot must have them in the cached shell (index.html loads both).
  // box-self.js is the box-identity module box-filter.js re-exports, so an offline boot needs it
  // in the same order the page loads it.
  '/m/program-collapse.js?v=__CTM_MOBILE_ASSET__',
  '/m/box-self.js?v=__CTM_MOBILE_ASSET__',
  '/m/box-filter.js?v=__CTM_MOBILE_ASSET__',
  // The Status page's freshness
  // model + return-receipt sender and the ONE shared row-age ticker — index.html loads both before
  // app.js, and the offline shell has to read the same verdict the live page does.
  '/m/status-freshness.js?v=__CTM_MOBILE_ASSET__',
  '/m/row-age-ticker.js?v=__CTM_MOBILE_ASSET__',
  // The phone's browser-pairing
  // approval cards. public/m/index.html loads it right before /m/app.js, whose ONE appended install line
  // mounts it, so an offline boot has to carry it too. No manual CACHE_NAME bump: the version keys on
  // __CTM_MOBILE_ASSET__ (rewritten below from this file's own bytes), so editing this file rolls it.
  '/m/desktop-pairing-card.js?v=__CTM_MOBILE_ASSET__',
  // The phone's delivery-status copy
  // table — index.html loads it before app.js, and the composer status of a send must render offline too.
  '/m/delivery-status-copy.js?v=__CTM_MOBILE_ASSET__',
  // The PhonePrompt model and the ONE prompt
  // card — index.html loads both before app.js (phone-prompt.js first), so the offline shell carries them.
  '/js/core/phone-prompt.js?v=__CTM_MOBILE_ASSET__',
  '/m/prompt-card.js?v=__CTM_MOBILE_ASSET__',
  '/m/active-row-reveal.js?v=__CTM_MOBILE_ASSET__',
  // The phone transcript's Top/Latest jump
  // cluster — index.html loads it right after active-row-reveal.js, so the offline shell carries it too.
  '/m/scroll-nav.js?v=__CTM_MOBILE_ASSET__',
  // The expanded reply card's
  // own Show less dock — index.html loads it right after scroll-nav.js, so the offline shell carries it too.
  '/m/show-less-dock.js?v=__CTM_MOBILE_ASSET__',
  // The one-time "Add to
  // Home Screen" hint — index.html loads it right after show-less-dock.js, so the offline shell carries
  // it too (an offline boot must still be able to offer the install).
  '/m/home-screen-hint.js?v=__CTM_MOBILE_ASSET__',
  // The phone transcript's reading anchor — index.html
  // loads it right after scroll-nav.js, so the offline shell carries it too.
  '/m/reading-anchor.js?v=__CTM_MOBILE_ASSET__',
  // The phone's "tap the By-prompt turn to fold/unfold its responses" gesture guard — index.html loads
  // it right before app.js, which wires each turn header through it, so the offline shell carries it too.
  '/m/prompt-turn-tap.js?v=__CTM_MOBILE_ASSET__',
  '/js/vendor/dompurify-3.4.17.min.js?v=__CTM_MOBILE_ASSET__',
  '/js/mobile-markdown-fallback.js?v=__CTM_MOBILE_ASSET__',
  '/js/mobile-review-core.js?v=__CTM_MOBILE_ASSET__',
  '/js/porter-stemmer.js?v=__CTM_MOBILE_ASSET__',
  '/js/session-search-utils.js?v=__CTM_MOBILE_ASSET__',
  '/js/session-phase.js?v=__CTM_MOBILE_ASSET__',
  '/js/session-home-buckets.js?v=__CTM_MOBILE_ASSET__',
  // The ONE owner-facing label policy. public/m/index.html
  // loads it right before active-session-groups.js, so an offline phone boots with the same labels.
  '/js/core/machine-owner-label.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/active-session-groups.js?v=__CTM_MOBILE_ASSET__',
  // The client's one copy of the path rules — public/m/index.html loads it on the same
  // line as active-session-groups.js, and an offline phone cannot render its machine cards without it.
  '/js/core/fs-path.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/client-platform.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/worker-tree.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/program-groups.js?v=__CTM_MOBILE_ASSET__',
  // The user-GROUP rule the phone's list renderer
  // resolves for its group layer is the desktop's own module, so an offline boot must have it too.
  '/js/core/user-groups.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/program-group-render.js?v=__CTM_MOBILE_ASSET__',
  // The phone Status model and the
  // service-grouping rule it resolves; public/m/index.html loads both, so the offline shell caches both.
  '/js/core/service-groups.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/phone-home-model.js?v=__CTM_MOBILE_ASSET__',
  // The grant card's failure copy: grant-card.js resolves it as a global, so an offline boot needs
  // it on the phone's cached shell too.
  '/js/core/grant-failure-text.js?v=__CTM_MOBILE_ASSET__',
  // The hub's grant-decision queue
  // (public/js/core/grant-card-queue.js, the desktop's own leaf). grant-card.js resolves it as a global
  // at CLICK time, so an offline boot that queues an Approve needs it on the cached shell too.
  '/js/core/grant-card-queue.js?v=__CTM_MOBILE_ASSET__',
  // The grant card's pure summary/expiry/group helpers (public/js/core/grant-card-util.js), split out of
  // grant-card.js under its 1500-line cap: index.html loads it just before grant-card.js, which resolves
  // them as globals, so an offline phone boot needs it on the cached shell too.
  '/js/core/grant-card-util.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/grant-card.js?v=__CTM_MOBILE_ASSET__',
  // The lane's hub-access ask row + decide path, split out of grant-card.js —
  // public/m/index.html loads it right after grant-card.js, so an offline boot renders the rows too.
  '/js/core/grant-card-hub-asks.js?v=__CTM_MOBILE_ASSET__',
  '/js/pasted-content.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/message-origin.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/provider-user-context-patterns.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/turn-activity-fold.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/disclosure-state.js?v=__CTM_MOBILE_ASSET__',
  '/js/core/session-update-runs.js?v=__CTM_MOBILE_ASSET__',
  '/js/background-work.js?v=__CTM_MOBILE_ASSET__',
  '/js/model-chip-label.js?v=__CTM_MOBILE_ASSET__',
  '/js/landing-chip-text.js?v=__CTM_MOBILE_ASSET__',
  '/js/git-count-text.js?v=__CTM_MOBILE_ASSET__',
  '/js/image-normalize.js?v=__CTM_MOBILE_ASSET__',
  '/js/ctm-uploader.js?v=__CTM_MOBILE_ASSET__',
  '/js/turn-step-model.js?v=__CTM_MOBILE_ASSET__',
  '/js/agent-command.js?v=__CTM_MOBILE_ASSET__',
  '/js/native-subagent-review.js?v=__CTM_MOBILE_ASSET__',
  '/js/review-target.js?v=__CTM_MOBILE_ASSET__',
  '/js/conversation-turn-cards.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/core.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/parts/01-functions.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/parts/02-functions.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/parts/03-functions.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/parts/04-functions.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/init/01.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/init/02.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/init/03.js?v=__CTM_MOBILE_ASSET__',
  '/js/message-renderer/init/04.js?v=__CTM_MOBILE_ASSET__',
  '/js/file-resolution-client.js?v=__CTM_MOBILE_ASSET__',
  '/js/file-context-menu.js?v=__CTM_MOBILE_ASSET__',
  '/js/file-reference.js?v=__CTM_MOBILE_ASSET__',
  '/js/terminal-reference-adapter.js?v=__CTM_MOBILE_ASSET__',
  '/js/document-review-links.js?v=__CTM_MOBILE_ASSET__',
  '/js/mobile-file-link-router.js?v=__CTM_MOBILE_ASSET__',
  '/js/client-error-sink.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda-turn-event-reducer.js?v=__CTM_MOBILE_ASSET__',
  '/css/agent-ui-primitives.css?v=__CTM_MOBILE_ASSET__',
  '/js/agent-ui-primitives.js?v=__CTM_MOBILE_ASSET__',
  '/css/memda.css?v=__CTM_MOBILE_ASSET__',
  '/css/machine-access.css?v=__CTM_MOBILE_ASSET__',
  // Unversioned on purpose: the hub styles arrive via machine-access.css's @import of this exact URL.
  '/css/machine-hub.css',
  '/js/memda-core.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/transport.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/shell.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/location.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/slack-cards.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/dictation.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/chat-conversation.js?v=__CTM_MOBILE_ASSET__',
  // The composer auto-grow, loaded by public/m/index.html right after the conversation.
  '/js/memda/composer-autosize.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/chat.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/inbox.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/jobs.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/skills.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/memory.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/connections.js?v=__CTM_MOBILE_ASSET__',
  '/js/memda/views/system.js?v=__CTM_MOBILE_ASSET__',
  '/js/app/models-paged-client.js?v=__CTM_MOBILE_ASSET__',
  '/js/private-model-lifetime.js?v=__CTM_MOBILE_ASSET__',
  '/js/coding-session-model-presentation.js?v=__CTM_MOBILE_ASSET__',
  '/js/session-model-picker-delegate-rows.js?v=__CTM_MOBILE_ASSET__',
  '/js/session-model-picker.js?v=__CTM_MOBILE_ASSET__',
  // The shared auth vocabulary + bounded trace ride the cached shell, in
  // dependency order (policy first), before every auth consumer the shell can boot offline.
  '/js/auth-recovery-policy.js?v=__CTM_MOBILE_ASSET__',
  '/js/auth-recovery-trace.js?v=__CTM_MOBILE_ASSET__',
  // The claim controller sits between the shared vocabulary and its own consumer (the
  // claim page's inline ceremony), so an offline claim entry still reaches the identity-first path.
  '/m/claim-recovery.js?v=__CTM_MOBILE_ASSET__',
  '/js/desktop-auth-bootstrap.js?v=__CTM_MOBILE_ASSET__',
  '/js/sidebar-active-reveal.js?v=__CTM_MOBILE_ASSET__',
  '/icon-32.png',
  '/icon-180.png',
  '/m/manifest.json',
];
function shellAssetPath(asset) {
  const query = asset.indexOf('?');
  return query === -1 ? asset : asset.slice(0, query);
}
const SHELL_ASSET_PATHS = new Set(SHELL_ASSETS.map(shellAssetPath));
const NETWORK_FIRST_PATHS = new Set([
  '/m/',
  ...[...SHELL_ASSET_PATHS].filter((path) => /\.(?:html|css|js)$/.test(path)),
]);

// One canonical (query-free) cache entry per allowlisted path, so any allowed
// `?v=` variant resolves to the same owned offline copy.
function shellCacheKey(url) {
  return new URL(url.pathname, self.location.origin).toString();
}

function hasSafeAssetQuery(url) {
  return url.search === '' || /^\?v=[A-Za-z0-9_.-]{1,128}$/.test(url.search);
}

function isEligibleShellRequest(request, url) {
  return request.method === 'GET'
    && url.origin === self.location.origin
    && !url.username
    && !url.password
    && SHELL_ASSET_PATHS.has(url.pathname)
    && hasSafeAssetQuery(url);
}

function isCacheableShellResponse(response, requestUrl) {
  if (!response || !response.ok || response.redirected || response.type === 'opaque' || response.type === 'opaqueredirect') {
    return false;
  }
  if (!response.url) return true;
  try {
    const finalUrl = new URL(response.url);
    return finalUrl.origin === self.location.origin
      && !finalUrl.username
      && !finalUrl.password
      && finalUrl.pathname === requestUrl.pathname
      && SHELL_ASSET_PATHS.has(finalUrl.pathname)
      && hasSafeAssetQuery(finalUrl);
  } catch {
    return false;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(SHELL_ASSETS.map(async (asset) => {
        const requestUrl = new URL(asset, self.location.origin);
        const response = await fetch(new Request(requestUrl.toString(), { cache: 'no-cache' }));
        if (!isCacheableShellResponse(response, requestUrl)) {
          throw new Error(`Invalid mobile shell asset response: ${requestUrl.pathname}`);
        }
        // Keep the exact versioned URL the page fetched and the canonical
        // path key every allowlisted `?v=` variant falls back to offline.
        if (requestUrl.search) await cache.put(requestUrl.toString(), response.clone());
        await cache.put(shellCacheKey(requestUrl), response);
      }));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((key) => isOwnedMobileCache(key) && key !== CACHE_NAME)
        .map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CTM_SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (event.data && event.data.type === 'CTM_PURGE_CACHES') {
    event.waitUntil(
      caches.keys()
        .then((keys) => Promise.all(keys.filter(isOwnedMobileCache).map((key) => caches.delete(key))))
        .then(async () => {
          if (navigator.clearAppBadge) {
            try { await navigator.clearAppBadge(); } catch {}
          }
        }),
    );
  }
});

self.addEventListener('sync', (event) => {
  if (event.tag !== 'ctm-remote-outbox') return;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        clients.forEach((client) => client.postMessage({ type: 'CTM_DRAIN_REMOTE_OUTBOX' }));
      }),
  );
});

// Network-first for app shell (HTML/CSS/JS) so code changes reach the phone
// on next reload instead of being trapped behind the old cache. Cache is only
// a fallback for offline use. Other assets (icons, manifest) stay cache-first.

// Compute the dev-tunnels edge 429 block window from the response headers and
// post it to every open client. Precedence mirrors reconnect-policy.js's
// edgeBlockFromHeaders (Retry-After -> x-ms-ratelimit-retry-after ->
// x-ms-ratelimit-reset -> 60 s); the SW cannot load window helpers, so the math is
// inlined and the two must stay in sync.
function edgeBlockFromHeadersSW(getHeader) {
  const now = Date.now();
  const kind = String(getHeader('x-ms-ratelimit-limit') || '').trim() === '0' ? 'account_quota' : 'unknown';
  const secondsFrom = (raw) => {
    const value = String(raw || '').trim();
    if (!value) return 0;
    if (/^\d+(\.\d+)?$/.test(value)) return Math.max(0, Math.ceil(Number(value) * 1000));
    const dateMs = Date.parse(value);
    return Number.isFinite(dateMs) ? Math.max(0, dateMs - now) : 0;
  };
  let retryAfterMs = secondsFrom(getHeader('Retry-After'));
  if (retryAfterMs > 0) return { retry_after_ms: retryAfterMs, blocked_until_ms: now + retryAfterMs, kind };
  retryAfterMs = secondsFrom(getHeader('x-ms-ratelimit-retry-after'));
  if (retryAfterMs > 0) return { retry_after_ms: retryAfterMs, blocked_until_ms: now + retryAfterMs, kind };
  const resetRaw = String(getHeader('x-ms-ratelimit-reset') || '').trim();
  if (/^\d+(\.\d+)?$/.test(resetRaw)) {
    const resetMs = Number(resetRaw) * 1000;
    // A reset stamp already in the past carries no forward window — fall through to
    // the 60 s default instead of telling the page "unblocked now" (mirrors
    // reconnect-policy.js).
    if (Number.isFinite(resetMs) && resetMs > now) {
      return { retry_after_ms: resetMs - now, blocked_until_ms: resetMs, kind };
    }
  }
  return { retry_after_ms: 60_000, blocked_until_ms: now + 60_000, kind };
}

function notifyEdgeBlocked(event, response) {
  try {
    const block = edgeBlockFromHeadersSW((name) => response.headers.get(name));
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        clients.forEach((client) => client.postMessage({
          type: 'CTM_EDGE_BLOCKED',
          retry_after_ms: block.retry_after_ms,
          blocked_until_ms: block.blocked_until_ms,
          kind: block.kind,
        }));
      }));
  } catch { /* expected: header access or client posting can fail on a torn-down response */ }
}

self.addEventListener('fetch', (event) => {
  let url;
  try { url = new URL(event.request.url); } catch { return; }
  const eligible = isEligibleShellRequest(event.request, url);
  // Any same-origin phone navigation also goes through the worker so an
  // edge 429 can fall back to the cached shell; it is never cached unless eligible.
  const edgeNavigation = event.request.mode === 'navigate'
    && event.request.method === 'GET'
    && url.origin === self.location.origin
    && !url.username
    && !url.password
    && url.pathname.startsWith('/m/');
  if (!eligible && !edgeNavigation) return;

  const cacheKey = eligible ? shellCacheKey(url) : null;
  const networkFirst = !eligible || NETWORK_FIRST_PATHS.has(url.pathname);
  event.respondWith((async () => {
    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch { /* expected: CacheStorage may be unavailable; continue network-only. */ }
    const cachedMatch = async (key) => {
      if (!cache || !key) return null;
      try { return (await cache.match(key)) || null; } catch { /* expected: a damaged or unavailable owned cache must not block the network or the next fallback. */ }
      return null;
    };
    // Offline / edge-blocked fallback: the request's own canonical entry, then (for a
    // navigation only) the cached phone shell.
    const cachedFallback = async () => (await cachedMatch(cacheKey))
      || (edgeNavigation ? await cachedMatch(shellCacheKey(new URL('/m/index.html', self.location.origin))) : null);

    if (!networkFirst) {
      const cached = await cachedMatch(cacheKey);
      if (cached) return cached;
    }

    // While the dev-tunnels edge quota-blocks the tunnel it answers every
    // request — navigations included — with a plain 429 page. Serve the cached app
    // shell instead so the phone keeps rendering the app (not the edge's HTML), and
    // tell the page how long the block lasts so it can park its own fetches and WS
    // connects (app.js applies CTM_EDGE_BLOCKED like a 429 seen by api()).
    try {
      const response = await fetch(new Request(event.request, { cache: 'no-cache' }));
      if (edgeNavigation && response.status === 429) {
        notifyEdgeBlocked(event, response);
        return (await cachedFallback()) || response;
      }
      if (cache && cacheKey && isCacheableShellResponse(response, url)) {
        try { await cache.put(cacheKey, response.clone()); } catch { /* expected: quota or policy failure must not replace a valid network response. */ }
      }
      return response;
    } catch {
      return (await cachedFallback()) || Response.error();
    }
  })());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = {}; }
  const declarative = payload.web_push === 8030 && payload.notification && typeof payload.notification === 'object'
    ? payload.notification
    : null;
  if (declarative) {
    if (!payload.title && declarative.title) payload.title = declarative.title;
    if (!payload.body && declarative.body) payload.body = declarative.body;
    if (!payload.data) payload.data = {};
    if (declarative.navigate && !payload.data.deepLink) payload.data.deepLink = declarative.navigate;
    if (declarative.app_badge && !payload.badgeCount) payload.badgeCount = declarative.app_badge;
  }
  const title = payload.title || 'CTM update';
  const options = {
    body: payload.body || 'Open CTM on your phone for details.',
    tag: payload.tag || payload.id || 'ctm-mobile',
    renotify: !!payload.renotify,
    timestamp: payload.timestamp || Date.now(),
    icon: '/icon-180.png',
    badge: '/icon-32.png',
    data: payload.data || {},
  };
  event.waitUntil((async () => {
    const badgeCount = Number(payload.badgeCount || payload.app_badge || 0);
    if (navigator.setAppBadge && badgeCount > 0) {
      try { await navigator.setAppBadge(badgeCount); } catch {}
    }
    await self.registration.showNotification(title, options);
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const deepLink = event.notification?.data?.deepLink || '/m/';
  let target = new URL('/m/', self.location.origin).toString();
  try {
    const parsed = new URL(deepLink, self.location.origin);
    if (parsed.origin === self.location.origin && parsed.pathname.startsWith('/m/')) {
      target = parsed.toString();
    }
  } catch { /* expected: malformed notification link falls back to the mobile home page. */ }
  event.waitUntil((async () => {
    if (navigator.clearAppBadge) {
      try { await navigator.clearAppBadge(); } catch {}
    }
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        if ('navigate' in client) await client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
