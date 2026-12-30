#!/usr/bin/env bash
# bridge-ensure: single source of truth for bridge recovery.
# Called every 5s by the wechat/qq hook glue (first ring, zero LLM) and
# every minute by neko-bridge-ensure.timer (second ring). Idempotent,
# non-blocking, no sleep: reinstall /etc units from home templates if
# missing/drifted, start inactive bridges with --no-block, optionally
# revive a local gateway if its healthz is down. Agent wake stays with
# the hooks' existing listener_unhealthy path if this keeps failing.
# Paths are env-overridable; defaults match the documented layout.
set -uo pipefail
export HOME="${HOME:-/home/hatch}"
export PATH=/opt/hatch/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
BASE="${BRIDGE_ENSURE_BASE:-$HOME/workspace/autostart}"
PROJECTS_DIR="${BRIDGE_PROJECTS_DIR:-$HOME/workspace/projects}"
STATE="$BASE/state"
mkdir -p "$STATE"

# 1) Non-blocking lock: overlapping 5s polls exit silently.
exec 9>/tmp/bridge-ensure.lock
/usr/bin/flock -n 9 || exit 0

now=$(date +%s)
# Throttled heartbeat so we can prove the hook glue actually executes.
hb="$STATE/last-ensure-epoch.txt"
last_hb=$(cat "$hb" 2>/dev/null || echo 0)
[[ "$last_hb" =~ ^[0-9]+$ ]] || last_hb=0
if [[ $((now - last_hb)) -ge 55 ]]; then printf '%s\n' "$now" > "$hb"; fi

log() { printf '{"at":"%s","event":"%s","detail":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >> "$STATE/ensure-ledger.jsonl" 2>/dev/null || true; }

# 2) Reinstall unit templates if missing/drifted (VM replacement wipes /etc).
need_reload=0
for u in neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.service neko-bridge-ensure.timer; do
  src="$BASE/units/$u"; dst="/etc/systemd/system/$u"
  if [[ -f "$src" ]] && ! cmp -s "$src" "$dst" 2>/dev/null; then
    if cp "$src" "$dst" 2>/dev/null; then need_reload=1; log "unit_reinstalled" "$u"; else log "unit_reinstall_failed" "$u"; fi
  fi
done
if [[ "$need_reload" -eq 1 ]]; then
  /usr/bin/systemctl daemon-reload 2>/dev/null || true
  /usr/bin/systemctl enable neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer >/dev/null 2>&1 || true
fi

# 3) Start bridges if not active/activating. Respect a 30s per-unit
#    restart cooldown so a crash-looping daemon is not hammered
#    every 5s; systemd Restart=on-failure handles in-process exits.
for u in neko-wechat-bridge neko-qq-bridge; do
  st=$(/usr/bin/systemctl is-active "$u.service" 2>/dev/null || true)
  [[ "$st" == "active" || "$st" == "activating" ]] && continue
  cd_file="$STATE/last-start-$u.txt"
  last_start=$(cat "$cd_file" 2>/dev/null || echo 0)
  [[ "$last_start" =~ ^[0-9]+$ ]] || last_start=0
  [[ $((now - last_start)) -lt 30 ]] && continue
  printf '%s\n' "$now" > "$cd_file"
  if /usr/bin/systemctl start --no-block "$u.service" 2>/dev/null; then
    log "bridge_start_issued" "$u state_was=${st:-unknown}"
  else
    # 4) systemd unavailable: degrade to setsid direct launch, never wait.
    case "$u" in
      neko-wechat-bridge) proj=wechat-ilink-bridge ;;
      *) proj=qq-bot-bridge ;;
    esac
    log "bridge_start_fallback_setsid" "$u"
    (cd "$PROJECTS_DIR/$proj" && setsid -f /usr/bin/node src/cli.mjs serve >> "state/listener.log" 2>&1 < /dev/null) || true
  fi
done

# Ensure timer (second ring) itself is running.
tst=$(/usr/bin/systemctl is-active neko-bridge-ensure.timer 2>/dev/null || true)
if [[ "$tst" != "active" ]]; then
  /usr/bin/systemctl start --no-block neko-bridge-ensure.timer 2>/dev/null || true
fi

# 5) Optional local gateway (127.0.0.1:18766): only when the gateway
#    script exists locally and BRIDGE_ENSURE_GATEWAY != 0. No systemd
#    unit by design; revive with 30s cooldown if healthz is down.
if [[ "${BRIDGE_ENSURE_GATEWAY:-1}" != "0" && -f "$PROJECTS_DIR/local-gateway/gateway.py" ]] && ! curl -s -m 1 http://127.0.0.1:18766/v1/healthz 2>/dev/null | grep -q '"ok": true'; then
  cd_file="$STATE/last-start-gateway.txt"
  last_start=$(cat "$cd_file" 2>/dev/null || echo 0)
  [[ "$last_start" =~ ^[0-9]+$ ]] || last_start=0
  if [[ $((now - last_start)) -ge 30 ]]; then
    printf '%s\n' "$now" > "$cd_file"
    log "gateway_restart_issued" "healthz_down"
    setsid -f /usr/bin/python3 "$PROJECTS_DIR/local-gateway/gateway.py" >> "$PROJECTS_DIR/local-gateway/state/gateway.log" 2>&1 < /dev/null || true
  fi
fi
exit 0
