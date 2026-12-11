#!/usr/bin/env bash
# Install (or refresh) the primary CTM / Memda watchdog as a systemd --user timer. Linux only.
#
#   bash tools/install-ctm-watchdog.sh            # install + enable, runs every 60 s
#   bash tools/install-ctm-watchdog.sh --uninstall
#
# The tick script is COPIED to ~/.memda/ctm-watchdog.sh, so a checkout mid-update (or a broken one)
# never takes the guard down with it; rerun this after changing tools/ctm-watchdog.sh.
# Pause it for maintenance:  touch ~/.memda/ctm-watchdog.hold   (rm to resume)
# Logs:                      journalctl --user -u ctm-watchdog -n 50
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || { echo "install-ctm-watchdog: Linux/systemd only (macOS uses launchd KeepAlive)" >&2; exit 2; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DEST="$HOME/.memda/ctm-watchdog.sh"

if [[ "${1:-}" == --uninstall ]]; then
  systemctl --user disable --now ctm-watchdog.timer 2>/dev/null || true
  rm -f "$UNIT_DIR/ctm-watchdog.timer" "$UNIT_DIR/ctm-watchdog.service"
  systemctl --user daemon-reload
  echo "ctm-watchdog removed ($DEST kept)"
  exit 0
fi

mkdir -p "$UNIT_DIR" "$(dirname "$DEST")"
install -m 0755 "$ROOT/tools/ctm-watchdog.sh" "$DEST"

cat > "$UNIT_DIR/ctm-watchdog.service" <<EOF
[Unit]
Description=CTM / Memda watchdog tick (starts a stopped or hung primary)

[Service]
Type=oneshot
EnvironmentFile=-%h/.memda/ctm-watchdog.env
ExecStart=/usr/bin/env bash $DEST
TimeoutStartSec=90
EOF

cat > "$UNIT_DIR/ctm-watchdog.timer" <<'EOF'
[Unit]
Description=Run the CTM / Memda watchdog every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now ctm-watchdog.timer
if [[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != yes ]]; then
  echo "warning: linger is off — the timer stops when you log out (loginctl enable-linger $USER)" >&2
fi
systemctl --user list-timers ctm-watchdog.timer --no-pager
