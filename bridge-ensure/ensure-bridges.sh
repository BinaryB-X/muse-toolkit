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
# Lock fd must NOT leak into setsid children (9>&- below): a daemon
# inheriting it holds the flock forever and every later ensure run
# exits silently at the lock -- self-healing dead while looking fine.
exec 9>"${BRIDGE_ENSURE_LOCK:-/tmp/bridge-ensure.lock}"
/usr/bin/flock -n 9 || exit 0

now=$(date +%s)
# Throttled heartbeat so we can prove the hook glue actually executes.
hb="$STATE/last-ensure-epoch.txt"
last_hb=$(cat "$hb" 2>/dev/null || echo 0)
[[ "$last_hb" =~ ^[0-9]+$ ]] || last_hb=0
if [[ $((now - last_hb)) -ge 55 ]]; then printf '%s\n' "$now" > "$hb"; fi

log() { printf '{"at":"%s","event":"%s","detail":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >> "$STATE/ensure-ledger.jsonl" 2>/dev/null || true; }

# Bridge selection: BRIDGE_ENSURE_BRIDGES=wechat,qq (default, both),
# =qq for QQ-only deployments (wechat unit is still installed from the
# template -- "built, not started": not enabled, never started, and the
# setsid fallback must not resurrect it), =wechat, or =none. Env wins;
# otherwise the first line of $BASE/bridges.conf (persistent home, so a
# QQ-only choice survives VM replacement); otherwise both.
BRIDGES_RAW="${BRIDGE_ENSURE_BRIDGES:-}"
if [[ -z "$BRIDGES_RAW" && -f "$BASE/bridges.conf" ]]; then
  BRIDGES_RAW="$(head -n 1 "$BASE/bridges.conf" 2>/dev/null | tr -d ' \t\r')"
fi
[[ -z "$BRIDGES_RAW" ]] && BRIDGES_RAW="wechat,qq"
BRIDGES_RAW="$(printf '%s' "$BRIDGES_RAW" | tr 'A-Z' 'a-z' | tr -d ' \t')"
[[ "$BRIDGES_RAW" == "all" ]] && BRIDGES_RAW="wechat,qq"
bridge_selected() { case ",$BRIDGES_RAW," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
SYSTEMCTL="${BRIDGE_SYSTEMCTL:-/usr/bin/systemctl}"
ETC_DIR="${BRIDGE_ETC_DIR:-/etc/systemd/system}"
# A masked unit is an explicit "never start this": systemctl start fails
# on it, and the old code then fell through to the setsid fallback and
# resurrected the bridge anyway. Masked units are skipped everywhere:
# no template reinstall over the /dev/null symlink, no enable, no start,
# no setsid fallback.
unit_masked() {
  if [[ -L "$ETC_DIR/$1" && "$(readlink "$ETC_DIR/$1" 2>/dev/null)" == "/dev/null" ]]; then return 0; fi
  [[ "$("$SYSTEMCTL" is-enabled "$1" 2>/dev/null || true)" == "masked" ]]
}

# 2) Reinstall unit templates if missing/drifted (VM replacement wipes /etc).
need_reload=0
for u in neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.service neko-bridge-ensure.timer; do
  src="$BASE/units/$u"; dst="$ETC_DIR/$u"
  unit_masked "$u" && continue
  if [[ -f "$src" ]] && ! cmp -s "$src" "$dst" 2>/dev/null; then
    if cp "$src" "$dst" 2>/dev/null; then need_reload=1; log "unit_reinstalled" "$u"; else log "unit_reinstall_failed" "$u"; fi
  fi
done
if [[ "$need_reload" -eq 1 ]]; then
  "$SYSTEMCTL" daemon-reload 2>/dev/null || true
  # Enable only selected bridges (+timer); unselected ones stay
  # installed-but-disabled so boot does not start them either.
  enable_list=(neko-bridge-ensure.timer)
  bridge_selected wechat && ! unit_masked neko-wechat-bridge.service && enable_list+=(neko-wechat-bridge.service)
  bridge_selected qq && ! unit_masked neko-qq-bridge.service && enable_list+=(neko-qq-bridge.service)
  "$SYSTEMCTL" enable "${enable_list[@]}" >/dev/null 2>&1 || true
  bridge_selected wechat || "$SYSTEMCTL" disable neko-wechat-bridge.service >/dev/null 2>&1 || true
  bridge_selected qq || "$SYSTEMCTL" disable neko-qq-bridge.service >/dev/null 2>&1 || true
fi

# 3) Start bridges if not active/activating. Respect a 30s per-unit
#    restart cooldown so a crash-looping daemon is not hammered
#    every 5s; systemd Restart=on-failure handles in-process exits.
for pair in wechat:neko-wechat-bridge qq:neko-qq-bridge; do
  bridge_selected "${pair%%:*}" || continue
  u="${pair##*:}"
  unit_masked "$u.service" && continue
  st=$("$SYSTEMCTL" is-active "$u.service" 2>/dev/null || true)
  [[ "$st" == "active" || "$st" == "activating" ]] && continue
  cd_file="$STATE/last-start-$u.txt"
  last_start=$(cat "$cd_file" 2>/dev/null || echo 0)
  [[ "$last_start" =~ ^[0-9]+$ ]] || last_start=0
  [[ $((now - last_start)) -lt 30 ]] && continue
  printf '%s\n' "$now" > "$cd_file"
  if "$SYSTEMCTL" start --no-block "$u.service" 2>/dev/null; then
    log "bridge_start_issued" "$u state_was=${st:-unknown}"
  else
    # 4) systemd unavailable: degrade to setsid direct launch, never
    #    wait -- but never for a masked unit (start failing because of
    #    a mask is intent, not an outage).
    if unit_masked "$u.service"; then log "bridge_start_skipped_masked" "$u"; continue; fi
    case "$u" in
      neko-wechat-bridge) proj=wechat-ilink-bridge ;;
      *) proj=qq-bot-bridge ;;
    esac
    log "bridge_start_fallback_setsid" "$u"
    (cd "$PROJECTS_DIR/$proj" && setsid -f /usr/bin/node src/cli.mjs serve >> "state/listener.log" 2>&1 < /dev/null 9>&-) || true
  fi
done

# Ensure timer (second ring) itself is running.
tst=$("$SYSTEMCTL" is-active neko-bridge-ensure.timer 2>/dev/null || true)
if [[ "$tst" != "active" ]]; then
  "$SYSTEMCTL" start --no-block neko-bridge-ensure.timer 2>/dev/null || true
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
    setsid -f /usr/bin/python3 "$PROJECTS_DIR/local-gateway/gateway.py" >> "$PROJECTS_DIR/local-gateway/state/gateway.log" 2>&1 < /dev/null 9>&- || true
  fi
fi
exit 0
