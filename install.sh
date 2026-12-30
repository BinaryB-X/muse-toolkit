#!/usr/bin/env bash
# One-shot install of the whole toolkit into the documented layout:
#   ~/workspace/projects/{wechat-ilink-bridge,qq-bot-bridge}
#   ~/workspace/autostart/{ensure-bridges.sh,units/,state/}
#   ~/hooks/scripts/{wechat-ilink-bridge,qq-bot-bridge}.sh  (glue, backed up)
# Runtime state/ and credentials are never overwritten. Re-running syncs
# code and re-registers units; existing hook scripts are backed up first.
#
# Usage: bash install.sh [--skip-npm] [--no-start]
# Before first start you still need your own credentials:
#   QQ:     QQ_APP_ID/QQ_APP_SECRET env, or qq-bot-bridge/state/credentials.json
#   WeChat: node src/cli.mjs login   (QR bind, state stays local)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECTS_DIR="${BRIDGE_PROJECTS_DIR:-$HOME/workspace/projects}"
SKIP_NPM=0; NO_START=""
for a in "$@"; do case "$a" in
  --skip-npm) SKIP_NPM=1 ;;
  --no-start) NO_START="--no-start" ;;
  *) echo "unknown arg: $a" >&2; exit 2 ;;
esac; done

for m in wechat-ilink-bridge qq-bot-bridge; do
  mkdir -p "$PROJECTS_DIR/$m/state"
  rsync -a --exclude state --exclude node_modules "$HERE/$m/" "$PROJECTS_DIR/$m/"
  echo "synced $m -> $PROJECTS_DIR/$m"
  if [[ "$SKIP_NPM" == 0 ]]; then
    (cd "$PROJECTS_DIR/$m" && npm install --no-audit --no-fund)
  fi
done

bash "$HERE/bridge-ensure/install.sh" $NO_START

mkdir -p "$HOME/hooks/scripts"
for h in wechat-ilink-bridge qq-bot-bridge; do
  dst="$HOME/hooks/scripts/$h.sh"
  if [[ -f "$dst" ]] && ! cmp -s "$HERE/bridge-ensure/hooks/$h.sh" "$dst"; then
    cp "$dst" "$dst.bak-$(date +%Y%m%d%H%M%S)"
    echo "backed up existing $dst"
  fi
  install -m 0755 "$HERE/bridge-ensure/hooks/$h.sh" "$dst"
done
echo "hook glue -> ~/hooks/scripts/"
echo
echo "Remaining manual step (by design, it carries your own instruction):"
echo "create two Muse event hooks, poll every 5s, script_timeout 30s,"
echo "from bridge-ensure/hooks/wechat-hook.example.json and"
echo "bridge-ensure/hooks/qq-hook.example.json — adapt the prompt's"
echo "称呼/语言/预算 to your agent, keep the claim+reply commands as-is."
echo "Verify: systemctl is-active neko-wechat-bridge neko-qq-bridge neko-bridge-ensure.timer"
