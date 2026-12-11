#!/bin/sh
# Installed root:root 0755 at /usr/local/libexec/ctm-claude-sandbox/bin/bwrap by
# tools/claude-sandbox-host.sh. AppArmor attaches profile ctm-claude-sandbox-launcher to THIS path.
exec /usr/bin/bwrap "$@"
