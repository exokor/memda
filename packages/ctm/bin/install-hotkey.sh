#!/bin/bash
# install-hotkey.sh — Build + install the CTM global screenshot hotkey as a signed .app bundle.
# Usage: bash install-hotkey.sh [install|uninstall|status]
#
# Why a .app bundle (not a bare binary): RegisterEventHotKey only delivers a global hotkey to a GUI
# app the window server recognizes. A bare launchd executable — even with setActivationPolicy(.accessory)
# — registers but never receives the keypress. Wrapping it in an LSUIElement .app (Info.plist + bundle
# identity), a peer of Coding Task Manager.app / Memda.app, is what makes it fire. NO TCC permission
# is needed (Carbon RegisterEventHotKey is not gated behind Accessibility).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# The signing keychain password: read from the environment, or prompt interactively on a TTY.
# Never a literal in this file.
SIGN_KEYCHAIN_PASSWORD="${MEMDA_SIGN_KEYCHAIN_PASSWORD:-}"
if [ -z "$SIGN_KEYCHAIN_PASSWORD" ] && [ -t 0 ]; then
  read -r -s -p "Signing keychain password: " SIGN_KEYCHAIN_PASSWORD
  echo
fi
SOURCE="$SCRIPT_DIR/ctm-hotkey.swift"
BUNDLE_DIR="$HOME/.memda/bundles/CTM-Screenshot.app"
EXEC="$BUNDLE_DIR/Contents/MacOS/ctm-hotkey"
BUNDLE_ID="com.memda.ctm.hotkey"
LEGACY_BINARY="$HOME/.local/bin/ctm-hotkey"   # pre-bundle build; removed on install
PLIST_NAME="com.ctm.hotkey"
PLIST="$HOME/Library/LaunchAgents/${PLIST_NAME}.plist"

case "${1:-install}" in
  install)
    echo "=== CTM Global Hotkey Installer ==="
    echo ""

    # 1. Compile the Carbon swift straight into the bundle's Contents/MacOS.
    echo "[1/4] Compiling hotkey app..."
    mkdir -p "$(dirname "$EXEC")"
    # Carbon: RegisterEventHotKey / InstallEventHandler. Cocoa: NSApplication (GUI app context).
    swiftc -O -o "$EXEC" "$SOURCE" -framework Cocoa -framework Carbon
    chmod +x "$EXEC"
    echo "      Exec: $EXEC"

    # 2. Write the bundle Info.plist (LSUIElement menu-bar accessory; bundle identity is what lets
    #    RegisterEventHotKey receive the global hotkey).
    echo "[2/4] Writing Info.plist..."
    cat > "$BUNDLE_DIR/Contents/Info.plist" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>CTM Screenshot</string>
  <key>CFBundleDisplayName</key><string>CTM Screenshot</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>ctm-hotkey</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLISTEOF

    # 3. Sign the whole bundle so it runs for every user (arm64 won't execute an unsigned binary):
    #    Developer ID Application first (stable, branded Team Identifier — like the daemon bundles),
    #    else the stable self-signed local cert, else ad-hoc. The hotkey needs NO TCC permission, so
    #    any valid signature suffices for it to register and fire.
    echo "[3/4] Signing bundle..."
    DEVID_HASH="$(security find-identity -v -p codesigning 2>/dev/null | awk '/Developer ID Application/ { print $2; exit }')"
    if [ -n "$DEVID_HASH" ] && codesign --force --deep --sign "$DEVID_HASH" --identifier "$BUNDLE_ID" "$BUNDLE_DIR" 2>/dev/null; then
      echo "      Signed (Developer ID)"
    else
      SIGN_KEYCHAIN="$HOME/.memda/memda-signing.keychain-db"
      SIGN_IDENTITY=""
      if [ -f "$SIGN_KEYCHAIN" ]; then
        security unlock-keychain -p "$SIGN_KEYCHAIN_PASSWORD" "$SIGN_KEYCHAIN" 2>/dev/null || true
        SIGN_IDENTITY="$(security find-certificate -a -c "Memda Local Signing" -Z "$SIGN_KEYCHAIN" 2>/dev/null | awk '/SHA-1 hash:/ { print $3; exit }')"
      fi
      if [ -n "$SIGN_IDENTITY" ] && {
        security set-key-partition-list -S apple-tool:,apple: -s -k "$SIGN_KEYCHAIN_PASSWORD" "$SIGN_KEYCHAIN" >/dev/null 2>&1 || true
        codesign --force --deep --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" --keychain "$SIGN_KEYCHAIN" "$BUNDLE_DIR" 2>/dev/null
      }; then
        echo "      Signed (Memda Local Signing)"
      else
        codesign --force --deep --sign - "$BUNDLE_DIR" 2>/dev/null && echo "      Signed (ad-hoc)" || echo "      Signing failed; continuing (hotkey needs no permission)."
      fi
    fi
    rm -f "$LEGACY_BINARY" 2>/dev/null || true  # migrate off any pre-bundle bare binary

    # 4. Create launchd plist (points at the bundle exec) + load it. Modern domain-target API:
    #    legacy `load`/`unload` fail "5: Input/output error" when the label carries a stale *disabled*
    #    override; `enable` clears it so bootstrap can re-load.
    echo "[4/4] Installing + starting LaunchAgent..."
    mkdir -p "$(dirname "$PLIST")" "$HOME/.local/log"
    cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${EXEC}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CTM_PORT</key>
    <string>3456</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${HOME}/.local/log/ctm-hotkey.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/.local/log/ctm-hotkey.log</string>
</dict>
</plist>
PLISTEOF

    UID_N="$(id -u)"
    SVC="gui/${UID_N}/${PLIST_NAME}"
    launchctl bootout "$SVC" 2>/dev/null || true
    launchctl enable "$SVC" 2>/dev/null || true
    launchctl bootstrap "gui/${UID_N}" "$PLIST" 2>/dev/null || launchctl load "$PLIST"
    launchctl kickstart -k "$SVC" 2>/dev/null || true

    echo ""
    echo "=== Installed! ==="
    echo "  Hotkey:  Cmd+Shift+S (global, works in any app)"
    echo "  App:     $BUNDLE_DIR"
    echo "  Log:     ~/.local/log/ctm-hotkey.log"
    echo ""
    echo "No permission prompt needed — the hotkey works immediately."
    echo "(The screenshot capture itself uses Screen Recording, handled by CTM.)"
    echo ""
    echo "To uninstall: bash $0 uninstall"
    ;;

  uninstall)
    echo "=== CTM Global Hotkey Uninstaller ==="
    # bootout (not `disable`): tear the job down but leave the label *enabled* so a future reinstall
    # isn't blocked by a disabled override.
    echo "Stopping daemon..."
    launchctl bootout "gui/$(id -u)/${PLIST_NAME}" 2>/dev/null || true
    rm -f "$PLIST" 2>/dev/null && echo "Removed: $PLIST" || true
    rm -rf "$BUNDLE_DIR" 2>/dev/null && echo "Removed: $BUNDLE_DIR" || true
    rm -f "$LEGACY_BINARY" 2>/dev/null || true
    echo "Done. Hotkey disabled."
    ;;

  status)
    echo "=== CTM Global Hotkey Status ==="
    [ -x "$EXEC" ] && echo "App:     $BUNDLE_DIR (installed)" || echo "App:     not installed"
    [ -f "$PLIST" ] && echo "Plist:   $PLIST (exists)" || echo "Plist:   not installed"
    if launchctl list 2>/dev/null | grep -q "$PLIST_NAME"; then
      echo "Daemon:  running (PID $(launchctl list | awk -v l="$PLIST_NAME" '$0 ~ l {print $1; exit}'))"
    else
      echo "Daemon:  not running"
    fi
    if [ -f "$HOME/.local/log/ctm-hotkey.log" ]; then
      echo "Log (last 3 lines):"
      tail -3 "$HOME/.local/log/ctm-hotkey.log" | sed 's/^/  /'
    fi
    ;;

  *)
    echo "Usage: $0 [install|uninstall|status]"
    exit 1
    ;;
esac
