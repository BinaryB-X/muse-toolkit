#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
# #014 first ring: pure-script bridge recovery, zero LLM, non-blocking.
/usr/bin/bash "$HOME/workspace/autostart/ensure-bridges.sh" >/dev/null 2>&1 || true

project_dir="$HOME/workspace/projects/qq-bot-bridge"
state_dir="$project_dir/state"
health_file="$state_dir/health.json"
inbox_file="$state_dir/inbox.json"
log_file="$state_dir/listener.log"
hook_state_dir="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/qq-bot-bridge}"
seen_file="$hook_state_dir/seen-message-ids.txt"
cooldown_file="$hook_state_dir/unhealthy-wake-epoch.txt"
mkdir -p "$hook_state_dir" "$state_dir"
touch "$seen_file"

pid_alive() {
  [[ -f "$health_file" ]] || return 1
  local pid cmdline cwd
  pid="$(jq -r '.pid // empty' "$health_file" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  [[ "$cmdline" == *"cli.mjs serve"* && "$cwd" == *"qq-bot-bridge"* ]]
}

healthy() {
  pid_alive || return 1
  local status updated age
  status="$(jq -r '.status // empty' "$health_file" 2>/dev/null || true)"
  [[ "$status" == "connected" || "$status" == "connecting" || "$status" == "reconnecting" ]] || return 1
  updated="$(jq -r '.updatedAt // empty' "$health_file" 2>/dev/null || true)"
  [[ -n "$updated" ]] || return 1
  age=$(( $(date +%s) - $(date -d "$updated" +%s 2>/dev/null || echo 0) ))
  [[ "$age" -ge 0 && "$age" -le 180 ]]
}

if [[ -f "$log_file" ]]; then
  log_size="$(stat -c %s "$log_file" 2>/dev/null || echo 0)"
  if [[ "$log_size" -gt 5242880 && "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    : > "$log_file"
  fi
fi

healthy_flag=0
if healthy; then
  healthy_flag=1
elif ! pid_alive && [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
  log "listener_starting" '{"reason":"pid_not_alive"}'
  if ! systemctl start neko-qq-bridge.service 2>/dev/null; then
    bash "$project_dir/systemd/install.sh" 2>/dev/null || true
    systemctl start neko-qq-bridge.service 2>/dev/null || (cd "$project_dir" && setsid -f /usr/bin/node src/cli.mjs serve >> "$log_file" 2>&1 < /dev/null)
  fi
  # Grace-window poll (2026-12-25): new process health lands ~4s after
  # start, so a fixed sleep 3 single check could misjudge self-heal as
  # failed and wake a worker needlessly. Poll every 1s for up to 15s;
  # healthy/alive at any point = success, only then fall through.
  for _ in $(seq 1 15); do
    if healthy || pid_alive; then healthy_flag=1; break; fi
    sleep 1
  done
  if [[ "$healthy_flag" -eq 1 ]]; then
    log "listener_started" '{}'
  fi
fi

now_epoch="$(date +%s)"
# v2.12.1 单次 jq 提取候选批次全部字段（此前每轮巡检 5-6 次全量扫描 inbox）
new_ids=(); earliest=0; latest=0; latest_text=""; has_c2c=0; has_group=0; bare_hold=""; all_followup=0
if [[ -f "$inbox_file" ]]; then
  batch_json="$(jq -c '[.messages[]? | select((.forwardedAt // null) == null and (.repliedAt // null) == null)] as $p
    | {ids: [$p[].id], texts: [$p[] | (.text // "")], times: [$p[] | (.receivedAt // "")],
       c2c: ([$p[] | select(.scene == "c2c")] | length),
       grp: ([$p[] | select((.scene // "group") != "c2c")] | length),
       bare_hold: (if ($p|length)>0 and ($p | all(.kind == "bare_mention")) then ([$p[].holdUntil // empty] | max // "") else "" end),
       all_followup: (if ($p|length)>0 and ($p | all(.followup == true)) then 1 else 0 end)}' "$inbox_file" 2>/dev/null || echo '{}')"
  while IFS= read -r mid; do
    [[ -n "$mid" ]] || continue
    grep -Fxq "$mid" "$seen_file" && continue
    new_ids+=("$mid")
  done < <(jq -r '.ids[]?' <<< "$batch_json")
  latest_text="$(jq -r '.texts | last // ""' <<< "$batch_json")"
  has_c2c="$(jq -r '.c2c // 0' <<< "$batch_json")"
  has_group="$(jq -r '.grp // 0' <<< "$batch_json")"
  bare_hold="$(jq -r '.bare_hold // ""' <<< "$batch_json")"
  all_followup="$(jq -r '.all_followup // 0' <<< "$batch_json")"
  while IFS= read -r received_at; do
    [[ -n "$received_at" ]] || continue
    ep="$(date -d "$received_at" +%s 2>/dev/null || echo 0)"
    if [[ "$ep" -gt 0 ]]; then
      [[ "$earliest" -eq 0 || "$ep" -lt "$earliest" ]] && earliest="$ep"
      [[ "$ep" -gt "$latest" ]] && latest="$ep"
    fi
  done < <(jq -r '.times[]?' <<< "$batch_json")
fi
new_count="${#new_ids[@]}"
quiet_needed=2
if [[ "$new_count" -gt 0 ]]; then
  if [[ "$latest_text" =~ (然后|还有|就是|而且|但是|因为|所以|，|、|：|:)$ ]]; then quiet_needed=4
  elif [[ "$latest_text" =~ (。|？|！|\?|!|…|~)$ || ${#latest_text} -ge 30 ]]; then quiet_needed=1; fi
fi
# 单独@ hold（v2.9.0，v2.12.1 缩至 7s）：批次全为 bare_mention 且未过 holdUntil 时等连发合并
if [[ "$new_count" -gt 0 && -n "$bare_hold" ]]; then
  hold_epoch="$(date -d "$bare_hold" +%s 2>/dev/null || echo 0)"
  if [[ "$now_epoch" -lt "$hold_epoch" ]]; then
    silent "bare_mention_hold" "{\"pending\":$new_count,\"healthy\":$healthy_flag}"
    exit 0
  fi
fi
# v2.12.1 续聊合并等待：上一批唤醒后 20s 内、纯续聊批次（无显式@）先攒一攒，
# 避免连发逐条唤醒 worker 串行排队（实测忙时 claim 28-52s 多为排队）；显式@/C2C 不等。
last_wake_file="$hook_state_dir/last-wake-epoch.txt"
if [[ "$new_count" -gt 0 && "$all_followup" -eq 1 && "$has_c2c" -eq 0 && "$earliest" -gt 0 ]]; then
  last_wake="$(cat "$last_wake_file" 2>/dev/null || echo 0)"
  if [[ $((now_epoch - last_wake)) -lt 20 && $((now_epoch - earliest)) -lt 15 ]]; then
    silent "followup_coalesce" "{\"pending\":$new_count,\"healthy\":$healthy_flag}"
    exit 0
  fi
fi
# C2C 单聊零防抖即时唤醒（Master 2026-12-18：先优化个人对话）；防抖只适用于纯群聊批次
if [[ "$has_c2c" -eq 0 && "$new_count" -ge 2 && "$latest" -gt 0 && $((now_epoch - latest)) -lt "$quiet_needed" && $((now_epoch - earliest)) -lt 8 ]]; then
  silent "batch_debounce" "{\"pending\":$new_count,\"healthy\":$healthy_flag}"
  exit 0
fi
if [[ "$new_count" -gt 0 ]]; then
  ids_json="$(printf '%s\n' "${new_ids[@]}" | jq -R . | jq -s .)"
  [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]] && printf '%s\n' "${new_ids[@]}" >> "$seen_file"
  detected_at="$(date -u -d "@$now_epoch" +%Y-%m-%dT%H:%M:%SZ)"
  # 群聊上下文注入（v2.10.0）：批次含群消息时带最近 15 条群对话流（作者/角色/时间/文本），
  # worker 据此理解指代与话题链；纯 C2C 批次不带（单聊上下文走 inbox 已回复记录）。
  group_context_json='[]'
  if [[ "$has_group" -gt 0 && -f "$state_dir/group-context.jsonl" ]]; then
    # v2.11 分层上下文：远期抽取摘要+在场标注+近期原文15条（cli context-pack）
    group_context_json="$(cd "$project_dir" && node src/cli.mjs context-pack 15 2>/dev/null || echo '[]')"
  fi
  payload="$(jq -cn --argjson message_ids "$ids_json" --arg detected_at "$detected_at" --arg latest_message_id "${new_ids[$((new_count-1))]}" --argjson group_context "$group_context_json" '{message_ids:$message_ids,count:($message_ids|length),batch:true,latest_message_id:$latest_message_id,detected_at:$detected_at,group_context:$group_context}')"
  [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]] && echo "$now_epoch" > "$last_wake_file"
  wake "new_qq_group_message" "$payload"
  exit 0
fi


# v2.12.2 看门狗：已认领(forwardedAt)超 120s 仍未回复的批次补唤醒一次，
# 防 worker 卡死/失败后消息被 seen 永久吞掉（2026-12-18 合并转发 9 附件实测）。
stale_seen_file="$hook_state_dir/stale-rewake-ids.txt"; touch "$stale_seen_file"
if [[ -f "$inbox_file" && "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
  stale_ids=()
  while IFS= read -r sid; do
    [[ -n "$sid" ]] || continue
    grep -Fxq "$sid" "$stale_seen_file" && continue
    stale_ids+=("$sid")
  done < <(jq -r --argjson now "$now_epoch" '.messages[]? | select(.forwardedAt != null and (.repliedAt // null) == null)
    | select(($now - (.forwardedAt | fromdateiso8601)) > 120) | .id' "$inbox_file" 2>/dev/null)
  if [[ "${#stale_ids[@]}" -gt 0 ]]; then
    printf '%s\n' "${stale_ids[@]}" >> "$stale_seen_file"
    ids_json="$(printf '%s\n' "${stale_ids[@]}" | jq -R . | jq -s .)"
    detected_at="$(date -u -d "@$now_epoch" +%Y-%m-%dT%H:%M:%SZ)"
    group_context_json='[]'
    [[ -f "$state_dir/group-context.jsonl" ]] && group_context_json="$(cd "$project_dir" && node src/cli.mjs context-pack 15 2>/dev/null || echo '[]')"
    payload="$(jq -cn --argjson message_ids "$ids_json" --arg detected_at "$detected_at" --arg latest_message_id "${stale_ids[$((${#stale_ids[@]}-1))]}" --argjson group_context "$group_context_json" '{message_ids:$message_ids,count:($message_ids|length),batch:true,stale_retry:true,latest_message_id:$latest_message_id,detected_at:$detected_at,group_context:$group_context}')"
    echo "$(date -u +%FT%TZ) [hook] stale_rewake ${#stale_ids[@]} 条超120s未回复补唤醒" >> "$log_file"
    wake "new_qq_group_message" "$payload"
    exit 0
  fi
fi

if [[ "$healthy_flag" -ne 1 ]]; then
  now="$(date +%s)"; last="$(cat "$cooldown_file" 2>/dev/null || echo 0)"
  if [[ $((now - last)) -lt 1800 && "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    silent "unhealthy_cooldown" '{"healthy":0}'
  fi
  [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]] && echo "$now" > "$cooldown_file"
  wake "listener_unhealthy" '{"healthy":0}'
fi
silent "no_new_qq_message" "{\"healthy\":$healthy_flag}"
