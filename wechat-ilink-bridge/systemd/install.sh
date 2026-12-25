#!/usr/bin/env bash
# Idempotent: install+enable+start bridge systemd units from persistent home.
# Safe to run from hook/cron after VM replacement (units in /etc may be lost).
set -euo pipefail
for pair in "wechat-ilink-bridge neko-wechat-bridge" "qq-bot-bridge neko-qq-bridge"; do
  set -- $pair
  src="$HOME/workspace/projects/$1/systemd/$2.service"
  dst="/etc/systemd/system/$2.service"
  if ! cmp -s "$src" "$dst" 2>/dev/null; then cp "$src" "$dst"; fi
done
systemctl daemon-reload
systemctl enable neko-wechat-bridge.service neko-qq-bridge.service >/dev/null
# start only if not active (singleton lock guards duplicates)
systemctl is-active --quiet neko-wechat-bridge.service || systemctl start neko-wechat-bridge.service || true
systemctl is-active --quiet neko-qq-bridge.service || systemctl start neko-qq-bridge.service || true
