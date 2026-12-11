// memda-presence — the Automatic owner pairing presence helper.
//
// It owns ONE Secure Enclave P-256 signing key whose USE requires Touch ID or the Mac login password
// (SecAccessControlCreateFlags [.privateKeyUsage, .userPresence]). CTM never holds the private key: it
// stores the enclave-WRAPPED blob (useless off this Mac) and asks for a signature. The enclave enforces
// the gesture below our process, so a local process that reads the blob still cannot sign without a
// gesture (the threat model).
//
// Subcommands:
//   memda-presence probe
//     -> {"ok":true,"secure_enclave":bool,"owner_auth":bool,"biometry":"touchid"|"faceid"|"opticid"|"none"}  exit 0
//   memda-presence pubkey --key <path>
//     creates the key if <path> is missing; writes the wrapped blob atomically (mode 0600)
//     -> {"ok":true,"public_key":"<base64 SPKI DER>","key_id":"<hex sha256(spki)[0..32]>"}  exit 0
//   memda-presence sign --key <path> --reason <text>   (payload on stdin, <= 4096 bytes)
//     -> {"ok":true,"signature":"<base64 DER>","key_id":"…"}                        exit 0
//     -> {"ok":false,"code":"cancelled"}                                            exit 3
//     -> {"ok":false,"code":"key_invalid"}                                          exit 4
//     -> {"ok":false,"code":"<other>"}                                              exit 5
//
// The hidden `--no-ui` flag on `sign` forces `interactionNotAllowed = true` so a TEST can prove the
// enclave gate (a sign under it must fail with no signature) WITHOUT ever raising a real Touch ID
// sheet. It is used only by tests-integration/presence-helper-macos.test.js. It is not a
// production flag and no caller passes it.

import Foundation
import CryptoKit
import LocalAuthentication
import Security

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj),
          let text = String(data: data, encoding: .utf8) else { return }
    FileHandle.standardOutput.write((text + "\n").data(using: .utf8)!)
}

func fail(_ code: String, _ exitCode: Int32) -> Never {
    emit(["ok": false, "code": code])
    exit(exitCode)
}

func argValue(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

func hexString(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
}

/// `key_id` = first 32 hex chars of sha256(SPKI DER bytes).
func keyIdentifier(spki: Data) -> String {
    String(hexString(Data(SHA256.hash(data: spki))).prefix(32))
}

func isLAError(_ error: Error) -> NSError? {
    let ns = error as NSError
    return ns.domain == LAError.errorDomain ? ns : nil
}

/// Load the enclave key at `path`, or create it (no UI) when the file is missing.
func loadOrCreateKey(path: String, allowCreate: Bool) throws -> SecureEnclave.P256.Signing.PrivateKey {
    let fm = FileManager.default
    let ctx = LAContext()
    ctx.interactionNotAllowed = true // creation/pure-read must never show a sheet
    if let blob = fm.contents(atPath: path), !blob.isEmpty {
        return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: ctx)
    }
    if !allowCreate { throw NSError(domain: "memda-presence", code: 4) }
    var acError: Unmanaged<CFError>?
    guard let accessControl = SecAccessControlCreateWithFlags(
        nil,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage, .userPresence],
        &acError
    ) else {
        throw acError?.takeRetainedValue() as Error? ?? NSError(domain: "memda-presence", code: 5)
    }
    let key = try SecureEnclave.P256.Signing.PrivateKey(
        accessControl: accessControl,
        authenticationContext: ctx
    )
    let blob = key.dataRepresentation
    let dir = (path as NSString).deletingLastPathComponent
    if !dir.isEmpty {
        try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true,
                                attributes: [.posixPermissions: 0o700])
    }
    // atomic: write a sibling temp then rename, mode 0600 throughout
    let tmp = path + ".tmp-\(getpid())"
    try blob.write(to: URL(fileURLWithPath: tmp), options: [])
    try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp)
    try? fm.removeItem(atPath: path)
    try fm.moveItem(atPath: tmp, toPath: path)
    return key
}

func cmdProbe() {
    var secureEnclave = false
    if #available(macOS 10.15, *) { secureEnclave = SecureEnclave.isAvailable }
    let ctx = LAContext()
    var authErr: NSError?
    let ownerAuth = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authErr)
    var bioErr: NSError?
    let bio = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioErr)
    var biometry = "none"
    if bio {
        switch ctx.biometryType {
        case .touchID: biometry = "touchid"
        case .faceID: biometry = "faceid"
        case .opticID: biometry = "opticid"
        default: biometry = "none"
        }
    }
    emit(["ok": true, "secure_enclave": secureEnclave, "owner_auth": ownerAuth, "biometry": biometry])
    exit(0)
}

func cmdPubkey(keyPath: String) {
    do {
        let key = try loadOrCreateKey(path: keyPath, allowCreate: true)
        let spki = key.publicKey.derRepresentation
        emit(["ok": true, "public_key": spki.base64EncodedString(), "key_id": keyIdentifier(spki: spki)])
        exit(0)
    } catch {
        fail("key_invalid", 4)
    }
}

func cmdSign(keyPath: String, reason: String, noUI: Bool) {
    let payload = FileHandle.standardInput.readDataToEndOfFile()
    if payload.count > 4096 { fail("payload_too_large", 5) }
    let fm = FileManager.default
    guard let blob = fm.contents(atPath: keyPath), !blob.isEmpty else { fail("key_invalid", 4) }
    let ctx = LAContext()
    ctx.localizedReason = String(reason.prefix(200))
    ctx.interactionNotAllowed = noUI
    do {
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: ctx)
        let signature = try key.signature(for: payload)
        let spki = key.publicKey.derRepresentation
        emit(["ok": true, "signature": signature.derRepresentation.base64EncodedString(),
              "key_id": keyIdentifier(spki: spki)])
        exit(0)
    } catch {
        if let ns = isLAError(error) {
            switch ns.code {
            case LAError.userCancel.rawValue, LAError.appCancel.rawValue,
                 LAError.systemCancel.rawValue, LAError.userFallback.rawValue:
                fail("cancelled", 3)
            default:
                fail("laerror_\(ns.code)", 5)
            }
        }
        // A blob this Mac's enclave cannot use (wrong machine, wiped/corrupt, wrong algorithm).
        fail("key_invalid", 4)
    }
}

let args = CommandLine.arguments
let command = args.count > 1 ? args[1] : ""

switch command {
case "probe":
    cmdProbe()
case "pubkey":
    guard let keyPath = argValue("--key"), !keyPath.isEmpty else { fail("missing_key_path", 5) }
    cmdPubkey(keyPath: keyPath)
case "sign":
    guard let keyPath = argValue("--key"), !keyPath.isEmpty else { fail("missing_key_path", 5) }
    let reason = argValue("--reason") ?? "approve owner access"
    let noUI = args.contains("--no-ui")
    cmdSign(keyPath: keyPath, reason: reason, noUI: noUI)
default:
    fail("unknown_command", 5)
}
