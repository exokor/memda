---
sidebar:
  order: 5
title: Approve Mac permissions on a new box
---

macOS grants privacy permissions — Full Disk Access, Screen Recording, Accessibility, Automation —
per Mac, to an app's code identity, not per person or per account. So a new box has to be approved on
that box's own screen, and nothing in CTM or on the hub can grant it for you.

CTM can detect a missing grant, ask you about it on every hub, open the right System Settings pane on
the box that needs it, and verify the result. It cannot turn the switch on. This page covers what you
will see and how to finish the approval, including on macOS 27.3 and later and on a managed Mac.

## What you'll see

Each box reports its own permission state, and every hub shows the same ask, naming the row and the
box it belongs to:

> **Turn on `<row>` for Memda on `<machine>`**

The ask stays in the inbox until the row is granted or you dismiss it, and it reaches every hub — you
do not have to be on the box's own dashboard to see it. Dismissing hides that ask only: a rebuilt app
comes back with a new code identity and asks again.

## What CTM can and cannot do

| Step | Automatable by CTM? | How |
|---|---|---|
| Detect which grant is missing on every box, as the right identity | **Yes** | The permissions snapshot on each box |
| Ask the owner, naming the machine and the row, and keep asking until granted or dismissed | **Yes** | A `permission` owner ask, merged on every hub |
| Open the right System Settings pane on that box and reveal Memda.app in Finder | **Yes**, on that box's screen | An `open` decision forwarded to the owning box |
| Hand the owner that box's screen | **Yes**, once Screen Sharing is on there | A `vnc://` link from the hub |
| Verify the grant and clear the ask | **Yes** | A `check` decision plus a re-probe while the ask is open |
| **Turn the switch on** | **No** | A person must click it in System Settings on that Mac, locally or over Screen Sharing. No script, ssh command or CTM action can turn these switches on. |
| Turn on Screen Sharing on a new box | **No** (not designed) | Turn it on once in System Settings > General > Sharing during box setup. |
| Pre-approve Full Disk Access / Accessibility / Automation | **Only via MDM** | A supervised MDM profile (PPPC, or declarative App settings on macOS 27+) from your admin. Screen Recording can never be pre-approved. |

## Approving from the hub

1. **Open on `<machine>`** — opens System Settings on that box's own screen, and reveals Memda.app in
   Finder so you can find it from the **+** panel. The pane opens on the box, not on the hub, because the permission
   belongs to that Mac.
2. **Screen Share** — a `vnc://` link to that box, so you can click the switch from where you are.
   [Screen Sharing](https://support.apple.com/guide/mac-help/turn-screen-sharing-on-or-off-mh11848/mac)
   lets you view that Mac's desktop and control it. Turn it on once on each new box first: System
   Settings > General > Sharing > Screen Sharing. Until then there is no reachable target for the link.
3. Click the switch in System Settings on that Mac.
4. **Check again** — re-probes the box. The ask clears itself once the row reads granted.

Whether a Screen Sharing session can flip the switch and finish the add-app (`+`) panel has **not been
confirmed by Apple documentation**. The ask does not depend on it working: it stays open until a fresh
check sees the grant.

Note that Remote Login's
[Allow full disk access for remote users](https://support.apple.com/guide/mac-help/allow-a-remote-computer-to-access-your-mac-mchlp1066/mac)
covers ssh sessions, not the Memda app, so it does not satisfy the Full Disk Access row.

## On macOS 27.3 and later

Apple changed the Full Disk Access link in macOS 27.3: it now opens the top-level **Privacy &
Security** pane instead of jumping straight to Full Disk Access, and drag-and-drop into the app list no
longer works ([Apple Developer Forums thread 858112](https://developer.apple.com/forums/thread/858112)).
When you land there:

1. Scroll to **Full Disk Access**.
2. Click **+**.
3. Choose **Memda** in Applications.
4. Turn on the switch beside Memda.

Drag-and-drop no longer works, so use **+** to locate the app.

## Managed Macs (MDM)

CTM builds a **Privacy Preferences Policy Control (PPPC)** profile for each Mac and pushes it through
**your own MDM server** — the self-hosted NanoMDM kit in `tools/mdm/`. Once a Mac is enrolled, its
grants arrive with no clicks.

Apple installs a PPPC payload only from a device management service, and only on a supervised Mac
([PPPC payload](https://support.apple.com/guide/deployment/privacy-preferences-policy-control-payload-dep38df53c2a/web)).
A Mac on **macOS 11 or later** is supervised by profile-based enrollment, with **no erase**, once a
local administrator approves the enrollment on that Mac
([About device supervision](https://support.apple.com/guide/deployment/about-device-supervision-dep1d89f0bff/web)).
You approve the enrollment once on each Mac.

A Mac already managed by an employer's MDM **cannot join a second MDM**, and erasing it does not help:
the erase just re-enrolls it in the same MDM. For that Mac the card offers **Profile for IT admin** —
give that file to your IT admin.

**CTM never installs a profile on the Mac itself; your MDM server does.** CTM only builds the profile.

On macOS 27, PPPC still covers the rows Memda needs. Apple's device-management schema keeps
`SystemPolicyAllFiles` (Full Disk Access), `AppleEvents`, `Calendar` and `Reminders` as PPPC services,
and deprecates `Accessibility`, `Camera`, `Microphone`, `SpeechRecognition` and `BluetoothAlways` in
27.0, moving them to the declarative `com.apple.configuration.app.settings` configuration
([com.apple.TCC.configuration-profile-policy](https://github.com/apple/device-management/blob/release/mdm/profiles/com.apple.TCC.configuration-profile-policy.yaml)).

Limits worth knowing:

- **Screen Recording can never be pre-approved**, and neither can Input Monitoring, Camera or
  Microphone: a profile can only deny them. `AllowStandardUserToSetSystemService` is valid only for the
  `ListenEvent` and `ScreenCapture` services
  ([com.apple.TCC.configuration-profile-policy](https://github.com/apple/device-management/blob/release/mdm/profiles/com.apple.TCC.configuration-profile-policy.yaml)).
  Switch these on by hand on the Mac.
- The profile targets the app by its **code requirement** (`codesign -dr - ~/Applications/Memda.app`);
  Apple says to copy everything after `designated =>`
  ([PPPC payload](https://support.apple.com/guide/deployment/privacy-preferences-policy-control-payload-dep38df53c2a/web)).
  An ad-hoc-signed build's requirement is its cdhash, which changes on every rebuild, so no profile can
  target it. A **signed, stable Memda build** has to come first.

**Owner-only steps, done once:**

- [ ] Pick the MDM's HTTPS name — your own domain, or a certificate you already have.
- [ ] Get the APNs push certificate. It needs an Apple Account, and it must be renewed every year with
  the same account, or every Mac enrolls again.
- [ ] Approve installing the server (the kit renders the files; it never installs them).
- [ ] Enroll each Mac once. On macOS 11 or later this needs no erase.
- [ ] Choose Memda's signing identity, so the profile has a stable code requirement to target.

If your Mac is not MDM-managed, approve the switch by hand on that Mac, locally or over Screen Sharing.

## Apple references

- [Privacy Preferences Policy Control payload](https://support.apple.com/guide/deployment/privacy-preferences-policy-control-payload-dep38df53c2a/web)
- [About device supervision](https://support.apple.com/guide/deployment/about-device-supervision-dep1d89f0bff/web)
- [com.apple.TCC.configuration-profile-policy](https://github.com/apple/device-management/blob/release/mdm/profiles/com.apple.TCC.configuration-profile-policy.yaml)
- [PrivacyPreferencesPolicyControl.Services.Identity](https://developer.apple.com/documentation/devicemanagement/privacypreferencespolicycontrol/services-data.dictionary/identity)
- [Manage privacy consent](https://support.apple.com/guide/deployment/manage-privacy-consent-dep1b0132508/web)
- [App settings declarative configuration](https://support.apple.com/guide/deployment/app-settings-configuration-depd65c456fa/web)
- [Allow a remote computer to access your Mac](https://support.apple.com/guide/mac-help/allow-a-remote-computer-to-access-your-mac-mchlp1066/mac)
- [Turn Mac screen sharing on or off](https://support.apple.com/guide/mac-help/turn-screen-sharing-on-or-off-mh11848/mac)
- [Apple Developer Forums 858112 — Full Disk Access in macOS 27.3](https://developer.apple.com/forums/thread/858112)
