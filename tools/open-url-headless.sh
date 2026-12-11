#!/usr/bin/env bash
set -euo pipefail

url=""
for arg in "$@"; do
  case "$arg" in
    http://*|https://*) url="$arg"; break ;;
  esac
done

if [[ -z "$url" ]]; then
  echo "open-url-headless: no URL argument" >&2
  exit 2
fi

sink="${CTM_PROVIDER_LOGIN_URL_SINK:-${CTM_DATA_DIR:-$HOME/.memda/data}/provider-login-urls.jsonl}"
provider="${CTM_PROVIDER_LOGIN_PROVIDER:-unknown}"
mkdir -p "$(dirname "$sink")"
export CTM_PROVIDER_LOGIN_URL_SINK="$sink"

node -e '
const fs = require("fs");
const row = {
  at: new Date().toISOString(),
  provider: process.env.CTM_PROVIDER_LOGIN_PROVIDER || "unknown",
  url: process.argv[1],
};
fs.appendFileSync(process.env.CTM_PROVIDER_LOGIN_URL_SINK, JSON.stringify(row) + "\n", { mode: 0o600 });
' "$url"

echo "Sign-in URL recorded for the Coding Agents card (${provider})."
