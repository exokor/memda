// ctm-screen-auth — request macOS Screen Recording ("Screen & System Audio Recording")
// permission for the current macOS responsible process.
//
// `screencapture` is checked by TCC against its responsible process, not only its own
// binary. CTM may capture directly under the CTM bundle identity, or through the
// ctm-disclaim + real-node bridge. This helper must run through that same responsible
// process path so CGRequestScreenCaptureAccess() prompts for the identity that the next
// `screencapture` call will actually use.
//
// `screencapture` never reliably surfaces the permission prompt; it just fails.
// CGRequestScreenCaptureAccess() DOES surface the prompt. After the user enables the
// permission, CTM should be relaunched for macOS to honor the new Screen Recording grant.
//
// Output (stdout): "granted" if access is already present, "requested" if we triggered the
// system prompt, "denied" if the request returned without access. Exit 0 only when granted.

import CoreGraphics
import Foundation

func emit(_ s: String) { FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!) }

// --preflight: report the current grant WITHOUT ever surfacing a prompt. Used to probe several
// candidate node identities and pick one that is ALREADY granted, so the common case needs no
// user action at all. (CGRequestScreenCaptureAccess would pop a dialog for each ungranted probe.)
if CommandLine.arguments.contains("--preflight") {
    let ok = CGPreflightScreenCaptureAccess()
    emit(ok ? "granted" : "denied")
    exit(ok ? 0 : 1)
}

if CGPreflightScreenCaptureAccess() {
    emit("granted")
    exit(0)
}
let granted = CGRequestScreenCaptureAccess()
emit(granted ? "granted" : "requested")
exit(granted ? 0 : 2)
