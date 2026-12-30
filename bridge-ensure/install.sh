#!/usr/bin/env bash
# Install bridge-ensure into the persistent home layout and register the
# systemd units. Idempotent; safe to re-run after VM replacement.
#
# Layout produced (defaults; override with env):
#   $BRIDGE_ENSURE_BASE   (~/workspace/autostart)
#     ensure-bridges.sh   single source of truth for recovery
#     units/*.service|timer  rendered templates (the /etc copies are
#                            disposable; these home copies are canonical)
#     state/              heartbeat + ledger (runtime, never commit)
#   Bridges are expected at $BRIDGE_PROJECTS_DIR/{wechat-ilink-bridge,qq-bot-bridge}
#
# Usage: bash install.sh [--no-start]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE="${BRIDGE_ENSURE_BASE:-$HOME/workspace/autostart}"
PROJECTS_DIR="${BRIDGE_PROJECTS_DIR:-$HOME/workspace/projects}"
mkdir -p "$BASE/units" "$BASE/state" \
  "$PROJECTS_DIR/wechat-ilink-bridge/state" "$PROJECTS_DIR/qq-bot-bridge/state"

install -m 0755 "$HERE/ensure-bridges.sh" "$BASE/ensure-bridges.sh"
for u in neko-wechat-bridge.service neko-qq-bridge.service \
         neko-bridge-ensure.service neko-bridge-ensure.timer; do
  sed -e "s|__HOME__|$HOME|g" \
      -e "s|__PROJECTS_DIR__|$PROJECTS_DIR|g" \
      -e "s|__AUTOSTART_DIR__|$BASE|g" \
      "$HERE/units/$u" > "$BASE/units/$u"
done
echo "rendered units -> $BASE/units"

# Register into /etc (disposable: VM replacement may wipe it; the hook
# glue + ensure timer reinstall from $BASE/units on their next tick).
for u in neko-wechat-bridge.service neko-qq-bridge.service \
         neko-bridge-ensure.service neko-bridge-ensure.timer; do
  cmp -s "$BASE/units/$u" "/etc/systemd/system/$u" 2>/dev/null \
    || cp "$BASE/units/$u" "/etc/systemd/system/$u"
done
systemctl daemon-reload
systemctl enable neko-wechat-bridge.service neko-qq-bridge.service \
  neko-bridge-ensure.timer >/dev/null
if [[ "${1:-}" != "--no-start" ]]; then
  systemctl start --no-block neko-wechat-bridge.service \
    neko-qq-bridge.service neko-bridge-ensure.timer || true
fi
echo "enabled: $(systemctl is-enabled neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer 2>/dev/null | tr '\n' ' ')"
echo "active:  $(systemctl is-active neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer 2>/dev/null | tr '\n' ' ')"
echo "next: create the two 5s hooks from bridge-ensure/hooks/*.example.json"
echo "      (first ring: hook glue runs ensure-bridges.sh before anything else)"
