#!/usr/bin/env swift
// ctm-hotkey — Global hotkey daemon for CTM
// Registers Cmd+Shift+S as a system-wide hotkey via Carbon's RegisterEventHotKey.
// When triggered, POSTs to CTM's screenshot API.
//
// NO special permission required. RegisterEventHotKey is narrowly scoped — the process only
// ever learns that this one combo was pressed, never any other input — so macOS does NOT gate
// it behind the Accessibility ("can read all keystrokes") permission that a CGEventTap or an
// NSEvent global monitor would require. This is the same API Electron/VS Code/Slack/Alfred use.
// Removing the Accessibility dependency is the whole point: the prior CGEventTap build bricked
// itself whenever the end user didn't grant Accessibility in time.
//
// Install: swiftc -> launchd plist (see install-hotkey.sh)

import Cocoa
import Carbon
import Foundation

// --- Configuration ---
let CTM_PORT = ProcessInfo.processInfo.environment["CTM_PORT"] ?? "3456"
let CTM_URL = "http://localhost:\(CTM_PORT)/api/screenshot"

// --- Hotkey: Cmd+Shift+S ---
// kVK_ANSI_S == 1 ('S'); Carbon modifier masks cmdKey | shiftKey.
let HOTKEY_KEYCODE: UInt32 = UInt32(kVK_ANSI_S)
let HOTKEY_MODIFIERS: UInt32 = UInt32(cmdKey | shiftKey)

func triggerScreenshot() {
    guard let url = URL(string: CTM_URL) else {
        print("[ctm-hotkey] Invalid URL: \(CTM_URL)")
        return
    }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    // Generous timeout: the server's response only returns AFTER capture+save, which can take a few
    // seconds on a slow machine or cold start. We don't need the body — this is fire-and-forget — so
    // a long ceiling just avoids a scary "Request failed: timed out" line when capture is merely slow.
    request.timeoutInterval = 60

    print("[ctm-hotkey] Screenshot triggered")  // log the FIRE immediately, before the async result
    URLSession.shared.dataTask(with: request) { _, response, error in
        // The server replies 201 Created on a successful capture+save; treat any 2xx as
        // success. Only a non-2xx status is worth logging as an error.
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            print("[ctm-hotkey] Server returned HTTP \(http.statusCode)")
        } else if let error = error {
            // CTM might not be running — that's fine, fail quietly.
            print("[ctm-hotkey] Request error: \(error.localizedDescription)")
        }
    }.resume()
}

// --- Carbon hot-key handler ---
// A registered hot key is delivered to us BEFORE the focused app sees it, so the combo is
// naturally consumed (no "Save As" in the foreground app) without the old return-nil tap hack.
func hotKeyHandler(_ next: EventHandlerCallRef?, _ event: EventRef?, _ userData: UnsafeMutableRawPointer?) -> OSStatus {
    triggerScreenshot()
    return noErr
}

// --- Main ---
setbuf(stdout, nil)  // unbuffered: this is a launchd daemon, its log must reflect state live
print("[ctm-hotkey] Starting global hotkey daemon (Cmd+Shift+S -> CTM Screenshot)")
print("[ctm-hotkey] CTM endpoint: \(CTM_URL)")

// A launchd LaunchAgent starts as a background-only process with no window-server connection,
// so Carbon's hot-key dispatcher would never deliver events to it. Promote to an "accessory"
// app (no Dock icon, no menu bar) to establish that connection — exactly what menu-bar-less
// hot-key utilities do. This needs no permission.
NSApplication.shared.setActivationPolicy(.accessory)

// Install the hot-key event handler once on the dispatcher target.
var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
InstallEventHandler(GetEventDispatcherTarget(), hotKeyHandler, 1, &eventType, nil, nil)

var hotKeyRef: EventHotKeyRef?
let hotKeyID = EventHotKeyID(signature: OSType(0x43544D4B) /* 'CTMK' */, id: 1)

func registerHotKey() -> Bool {
    if hotKeyRef != nil { return true }
    let status = RegisterEventHotKey(
        HOTKEY_KEYCODE, HOTKEY_MODIFIERS, hotKeyID,
        GetEventDispatcherTarget(), 0, &hotKeyRef
    )
    return status == noErr && hotKeyRef != nil
}

if registerHotKey() {
    print("[ctm-hotkey] Global hotkey registered. Press Cmd+Shift+S anywhere to screenshot.")
} else {
    // NEVER exit on failure — that's what bricked the old CGEventTap daemon (clean exit +
    // KeepAlive/SuccessfulExit:false → launchd refuses to restart). Stay alive and retry so a
    // transient failure (e.g. another app momentarily holding the combo) self-heals.
    print("[ctm-hotkey] WARNING: hotkey registration failed; retrying every 5s…")
    Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { timer in
        if registerHotKey() {
            print("[ctm-hotkey] Global hotkey registered. Press Cmd+Shift+S anywhere to screenshot.")
            timer.invalidate()
        }
    }
}

print("[ctm-hotkey] Press Ctrl+C to stop.")

// Run the Cocoa run loop (pumps Carbon hot-key events); blocks forever.
NSApp.run()
