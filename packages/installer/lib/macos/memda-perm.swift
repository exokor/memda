// memda-perm — the macOS permission probe/requester that ships inside Memda.app
// (Contents/Helpers/memda-perm). It is the helper the permission registry
// (packages/shared/macos-permissions.js, probeHelper) runs as
// `memda-perm status <kind> [target]` and parses as one line of JSON on stdout.
//
// Output contract (matches mapHelperStatus in the registry): every line is
//   {"status":"granted"|"denied"|"not_determined"}            (a status was determined)
//   {"status":"unknown","error":"<code>"}                     (exit 2)
// The registry only ever runs `status`; `request` exists for the Setup wizard's explicit
// consent action. A status probe must never surface a prompt (status uses askUserIfNeeded=false).

import Foundation
import Darwin
import CoreGraphics
import EventKit
import UserNotifications
import Carbon

func emit(_ line: String) { FileHandle.standardOutput.write(Data((line + "\n").utf8)) }
func emitStatus(_ status: String) { emit("{\"status\":\"\(status)\"}") }
func emitUnknown(_ code: String) -> Never { emit("{\"status\":\"unknown\",\"error\":\"\(code)\"}"); exit(2) }

// --- Screen Recording -------------------------------------------------------------------------

func screen(verb: String) -> Never {
    if verb == "request" {
        if CGPreflightScreenCaptureAccess() { emitStatus("granted"); exit(0) }
        // CGRequestScreenCaptureAccess() surfaces the system prompt and returns whether access is
        // now present. A false reading means the prompt was shown or a prior denial stands; the
        // public API does not distinguish the two, so report "requested" (what ctm-screen-auth.swift
        // does too).
        _ = CGRequestScreenCaptureAccess()
        emitStatus("requested")
        exit(0)
    }
    emitStatus(CGPreflightScreenCaptureAccess() ? "granted" : "denied")
    exit(0)
}

// --- Automation (Apple events) ------------------------------------------------------------------

func aePermission(_ bundleId: String, ask: Bool) -> OSStatus {
    var target = AEAddressDesc()
    let bytes = Array(bundleId.utf8)
    var created: OSErr = 0
    bytes.withUnsafeBufferPointer { buf in
        created = AECreateDesc(DescType(typeApplicationBundleID), buf.baseAddress, buf.count, &target)
    }
    if created != noErr { return OSStatus(created) }
    defer { AEDisposeDesc(&target) }
    return AEDeterminePermissionToAutomateTarget(&target, AEEventClass(kAECoreSuite), AEEventID(kAEGetData), ask)
}

let ERR_AE_EVENT_NOT_PERMITTED: OSStatus = -1743
let ERR_AE_WOULD_REQUIRE_CONSENT: OSStatus = -1744
let PROC_NOT_FOUND: OSStatus = -600

func automation(bundleId: String, ask: Bool) -> Never {
    let status = aePermission(bundleId, ask: ask)
    switch status {
    case noErr: emitStatus("granted")
    case ERR_AE_EVENT_NOT_PERMITTED: emitStatus("denied")
    case ERR_AE_WOULD_REQUIRE_CONSENT: emitStatus("not_determined")
    case PROC_NOT_FOUND: emitUnknown("app_not_running")
    default: emitUnknown("osstatus_\(status)")
    }
    exit(0)
}

// --- Calendars / Reminders ----------------------------------------------------------------------

func entityStatus(_ entity: EKEntityType) -> String {
    let status = EKEventStore.authorizationStatus(for: entity)
    if #available(macOS 14.0, *) {
        switch status {
        case .authorized, .fullAccess: return "granted"
        case .denied, .restricted: return "denied"
        default: return "not_determined"
        }
    }
    switch status {
    case .authorized: return "granted"
    case .denied, .restricted: return "denied"
    default: return "not_determined"
    }
}

func entityRequest(_ entity: EKEntityType) -> Never {
    let store = EKEventStore()
    let semaphore = DispatchSemaphore(value: 0)
    var granted = false
    var failed: Error?
    let done: (Bool, Error?) -> Void = { ok, error in granted = ok; failed = error; semaphore.signal() }
    if #available(macOS 14.0, *) {
        if entity == .event { store.requestFullAccessToEvents(completion: done) }
        else { store.requestFullAccessToReminders(completion: done) }
    } else if entity == .event {
        store.requestAccess(to: .event, completion: done)
    } else {
        store.requestAccess(to: .reminder, completion: done)
    }
    if semaphore.wait(timeout: .now() + 15) == .timedOut { emitUnknown("timeout") }
    if failed != nil { emitUnknown("request_failed") }
    emitStatus(granted ? "granted" : "denied")
    exit(0)
}

// --- Notifications ------------------------------------------------------------------------------

func notificationStatus() -> Never {
    // UNUserNotificationCenter.current() needs a bundle identifier; a bare helper executable
    // outside any .app has none, and calling it would raise an uncatchable ObjC exception.
    if Bundle.main.bundleIdentifier == nil { emitUnknown("no_bundle") }
    let semaphore = DispatchSemaphore(value: 0)
    var result = "unknown"
    UNUserNotificationCenter.current().getNotificationSettings { settings in
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: result = "granted"
        case .denied: result = "denied"
        case .notDetermined: result = "not_determined"
        @unknown default: result = "not_determined"
        }
        semaphore.signal()
    }
    if semaphore.wait(timeout: .now() + 5) == .timedOut { emitUnknown("timeout") }
    emitStatus(result)
    exit(0)
}

func notificationRequest() -> Never {
    if Bundle.main.bundleIdentifier == nil { emitUnknown("no_bundle") }
    let semaphore = DispatchSemaphore(value: 0)
    var granted = false
    var failed: Error?
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { ok, error in
        granted = ok; failed = error; semaphore.signal()
    }
    if semaphore.wait(timeout: .now() + 15) == .timedOut { emitUnknown("timeout") }
    if failed != nil { emitUnknown("request_failed") }
    emitStatus(granted ? "granted" : "denied")
    exit(0)
}

// --- dispatch -----------------------------------------------------------------------------------

let args = Array(CommandLine.arguments.dropFirst())
let verb = args.count > 0 ? args[0] : ""
let kind = args.count > 1 ? args[1] : ""

switch (verb, kind) {
case ("status", "screen"), ("request", "screen"):
    screen(verb: verb)
case ("status", "automation"), ("request", "automation"):
    guard args.count > 2, !args[2].isEmpty else { emitUnknown("missing_target") }
    automation(bundleId: args[2], ask: verb == "request")
case ("status", "calendars"):
    emitStatus(entityStatus(.event)); exit(0)
case ("request", "calendars"):
    entityRequest(.event)
case ("status", "reminders"):
    emitStatus(entityStatus(.reminder)); exit(0)
case ("request", "reminders"):
    entityRequest(.reminder)
case ("status", "notifications"):
    notificationStatus()
case ("request", "notifications"):
    notificationRequest()
default:
    emitUnknown("unknown_command")
}
