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
# BRIDGE_ENSURE_BRIDGES=qq installs a QQ-only deployment: the wechat
# unit template is still rendered/installed ("built, not started") but
# not enabled or started, and the choice is persisted to
# $BASE/bridges.conf so ensure-bridges.sh keeps honouring it after a
# VM replacement. Default (unset) is wechat,qq. =wechat / =none work too.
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
  # A masked unit (/etc symlink -> /dev/null) is explicit "never start":
  # do not copy over the mask.
  if [[ -L "/etc/systemd/system/$u" && "$(readlink "/etc/systemd/system/$u")" == "/dev/null" ]]; then
    echo "masked, left alone: $u"; continue
  fi
  cmp -s "$BASE/units/$u" "/etc/systemd/system/$u" 2>/dev/null \
    || cp "$BASE/units/$u" "/etc/systemd/system/$u"
done
# Bridge selection (see header): persist non-default choice for ensure.
BRIDGES="${BRIDGE_ENSURE_BRIDGES:-wechat,qq}"
BRIDGES="$(printf '%s' "$BRIDGES" | tr 'A-Z' 'a-z' | tr -d ' \t')"
[[ "$BRIDGES" == "all" ]] && BRIDGES="wechat,qq"
if [[ -n "${BRIDGE_ENSURE_BRIDGES:-}" ]]; then
  printf '%s\n' "$BRIDGES" > "$BASE/bridges.conf"
fi
selected() { case ",$BRIDGES," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
enable_list=(neko-bridge-ensure.timer)
selected wechat && enable_list+=(neko-wechat-bridge.service)
selected qq && enable_list+=(neko-qq-bridge.service)
systemctl daemon-reload
systemctl enable "${enable_list[@]}" >/dev/null
selected wechat || systemctl disable neko-wechat-bridge.service >/dev/null 2>&1 || true
selected qq || systemctl disable neko-qq-bridge.service >/dev/null 2>&1 || true
if [[ "${1:-}" != "--no-start" ]]; then
  systemctl start --no-block "${enable_list[@]}" || true
fi
echo "enabled: $(systemctl is-enabled neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer 2>/dev/null | tr '\n' ' ')"
echo "active:  $(systemctl is-active neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer 2>/dev/null | tr '\n' ' ')"
echo "bridges selected: $BRIDGES (unselected units installed but not enabled/started)"
echo "next: create the 5s hook(s) for the selected bridge(s) from bridge-ensure/hooks/*.example.json"
echo "      (first ring: hook glue runs ensure-bridges.sh before anything else)"
