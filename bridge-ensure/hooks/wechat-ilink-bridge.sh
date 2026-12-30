#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
# #014 first ring: pure-script bridge recovery, zero LLM, non-blocking.
/usr/bin/bash "$HOME/workspace/autostart/ensure-bridges.sh" >/dev/null 2>&1 || true

project_dir="${WECHAT_BRIDGE_PROJECT_DIR:-$HOME/workspace/projects/wechat-ilink-bridge}"
state_dir="$project_dir/state"
inbox_file="${WECHAT_BRIDGE_INBOX_FILE:-$state_dir/inbox.json}"
health_file="$state_dir/health.json"
log_file="$state_dir/listener.log"
hook_state_dir="${WECHAT_BRIDGE_HOOK_STATE_DIR:-$HOME/hooks/state/wechat-ilink-bridge}"
seen_file="$hook_state_dir/seen-message-ids.txt"
cooldown_file="$hook_state_dir/unhealthy-wake-epoch.txt"
# Lease/attempt state (2026-12-27, Gemini #007 c): per-id JSON
# {attempt,lastWakeEpoch,status,noticeTries,noticeLastEpoch} replaces
# the one-shot stale-rewake list. Initial wake = attempt 1; rewake
# attempt 2 after 150s lease, attempt 3 after another 180s; still
# unreplied 180s after attempt 3 -> failed + one deterministic notice.
attempts_file="$hook_state_dir/rewake-attempts.json"
attempts_lock_file="$hook_state_dir/rewake-attempts.lock"
mkdir -p "$hook_state_dir" "$state_dir"
touch "$seen_file"
if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
  if [[ ! -f "$attempts_file" ]] || ! jq -e 'type == "object"' "$attempts_file" >/dev/null 2>&1; then
    printf '{}\n' > "$attempts_file"
  fi
fi

listener_healthy() {
  [[ -f "$health_file" ]] || return 1
  local pid status updated_epoch now_epoch age cmdline
  pid="$(jq -r '.pid // empty' "$health_file" 2>/dev/null || true)"
  status="$(jq -r '.status // empty' "$health_file" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  [[ "$cmdline" == *"src/cli.mjs serve"* ]] || return 1
  if [[ "$status" == "session_paused" ]]; then
    return 0
  fi
  [[ "$status" == "listening" || "$status" == "error" || "$status" == "starting" ]] || return 1
  # #013: regardless of status, no successful poll >240s = unhealthy
  local base_ms started_ms thaw_ms now_ms
  base_ms="$(jq -r '.lastSuccessPollAt // .startedAt // empty' "$health_file" 2>/dev/null || true)"
  if [[ "$base_ms" =~ ^[0-9]+$ ]]; then
    now_ms=$(( $(date +%s) * 1000 ))
    if [[ $((now_ms - base_ms)) -gt 240000 ]]; then
      started_ms="$(jq -r '.startedAt // 0' "$health_file" 2>/dev/null || echo 0)"
      thaw_ms="$(jq -r '.lastThawAt // 0' "$health_file" 2>/dev/null || echo 0)"
      [[ "$started_ms" =~ ^[0-9]+$ ]] || started_ms=0
      [[ "$thaw_ms" =~ ^[0-9]+$ ]] || thaw_ms=0
      if [[ $((now_ms - started_ms)) -lt 30000 || $((now_ms - thaw_ms)) -lt 30000 ]]; then return 0; fi
      return 1
    fi
  fi
  updated_epoch="$(jq -r '.updatedAt // empty' "$health_file" 2>/dev/null || true)"
  [[ -n "$updated_epoch" ]] || return 1
  updated_epoch="$(date -d "$updated_epoch" +%s 2>/dev/null || echo 0)"
  now_epoch="$(date +%s)"
  age=$((now_epoch - updated_epoch))
  [[ "$age" -ge 0 && "$age" -le 180 ]]
}

listener_pid_alive() {
  [[ -f "$health_file" ]] || return 1
  local pid cmdline
  pid="$(jq -r '.pid // empty' "$health_file" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  [[ "$cmdline" == *"src/cli.mjs serve"* ]]
}

if [[ -f "$log_file" ]]; then
  log_size="$(stat -c %s "$log_file" 2>/dev/null || echo 0)"
  if [[ "$log_size" -gt 5242880 && "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    : > "$log_file"
  fi
fi

healthy=0
health_ledger="$state_dir/health-ledger.jsonl"
ledger() { printf '{"at":"%s","event":"%s","detail":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >> "$health_ledger" 2>/dev/null || true; }
if listener_healthy; then
  healthy=1
elif [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
  # #013: respect systemd activating window + 30s hook restart cooldown
  if [[ "$(systemctl is-active neko-wechat-bridge.service 2>/dev/null || true)" == "activating" ]]; then
    healthy=1
  elif [[ -f "$hook_state_dir/last-hook-restart-epoch.txt" ]] && [[ $(( $(date +%s) - $(cat "$hook_state_dir/last-hook-restart-epoch.txt" 2>/dev/null || echo 0) )) -lt 30 ]]; then
    healthy=1
  else
  date +%s > "$hook_state_dir/last-hook-restart-epoch.txt"
  # Self-heal patrol: unhealthy covers dead pid AND zombie (alive but
  # heartbeat stale >180s, 2026-12-19 incident). Kill zombie, clear lock,
  # restart, ledger it; only wake Master if restart also fails.
  zombie_pid=""
  if listener_pid_alive; then
    zombie_pid="$(jq -r '.pid // empty' "$health_file" 2>/dev/null || true)"
    log "listener_zombie_kill" "{\"pid\":${zombie_pid:-0}}"
    ledger "zombie_kill" "pid=${zombie_pid}"
    kill "$zombie_pid" 2>/dev/null || true
    sleep 2
    kill -9 "$zombie_pid" 2>/dev/null || true
    rm -f "$state_dir/serve.lock"
  fi
  log "listener_starting" '{"reason":"unhealthy_self_heal"}'
  # Prefer systemd autostart unit (2026-12-25); reinstall from persistent
  # home if VM replacement dropped /etc unit. Fallback: direct setsid.
  if ! systemctl start neko-wechat-bridge.service 2>/dev/null; then
    bash "$project_dir/systemd/install.sh" 2>/dev/null || true
    systemctl start neko-wechat-bridge.service 2>/dev/null || (cd "$project_dir" && setsid -f /usr/bin/node src/cli.mjs serve >> "$log_file" 2>&1 < /dev/null)
  fi
  # Grace-window poll (2026-12-25): new process SERVING/health lands ~4s
  # after start, so a fixed sleep 3 single check mis-logged
  # self_heal_restart_failed and woke a worker needlessly. Poll every 1s
  # for up to 15s; healthy at any point = success, only then failure.
  for _ in $(seq 1 15); do
    if listener_healthy; then healthy=1; break; fi
    sleep 1
  done
  if [[ "$healthy" -eq 1 ]]; then
    log "listener_started" '{}'
    ledger "self_heal_restart_ok" "zombie=${zombie_pid:-none}"
  else
    ledger "self_heal_restart_failed" "zombie=${zombie_pid:-none}"
  fi
  fi
fi

# Attempts read-modify-write is flock-serialized (polls can overlap
# during self-heal/notice send); the lock is released before any
# wake/send so children never inherit a held lock. State is updated
# BEFORE wake on purpose: a lost wake is retried next lease expiry,
# while duplicate processing is fenced by cli send-locks.
attempts_lock_acquire() {
  exec 9>"$attempts_lock_file"
  flock 9
}
attempts_lock_release() {
  flock -u 9
  exec 9>&-
}
# update_attempts '<jq filter on attempts object>' [extra jq args...]
# Prunes entries whose message is replied/gone, writes atomically.
# Caller must hold the attempts lock. now_epoch must be set.
update_attempts() {
  local filter="$1"; shift
  local tmp
  tmp="$(mktemp "$hook_state_dir/.rewake-attempts.XXXXXX")" || return 1
  if jq -c --slurpfile inbox "$inbox_file" --argjson now "$now_epoch" "$@" '
      ($inbox[0].messages // [] | map(select((.repliedAt // null) == null) | .id)) as $live
      | with_entries(select(.key as $k | $live | index($k)))
      | ('"$filter"')' "$attempts_file" > "$tmp" 2>/dev/null; then
    mv "$tmp" "$attempts_file"
  else
    rm -f "$tmp"
    return 1
  fi
}

# Batching / debounce: Master often sends image + text back to back and
# wants ONE combined reply, not one reply per message. All unseen,
# unforwarded messages in a poll form a single batch. If the batch has
# multiple messages or any image and the newest message arrived less
# than QUIET_SECS ago, defer the wake to a later poll so follow-up
# messages join the same batch; never defer once the oldest message
# in the batch is MAX_WAIT_SECS old. A single plain-text message wakes
# immediately with no added delay. Deferred ids are NOT written to the
# seen file, so they cannot be lost.
QUIET_SECS=6
MAX_WAIT_SECS=20
now_epoch="${WECHAT_BRIDGE_NOW_EPOCH:-$(date +%s)}"
new_ids=()
batch_has_media=0
earliest_epoch=0
latest_epoch=0
if [[ -f "$inbox_file" ]]; then
  candidates="$(jq -r '.messages[]? | select((.forwardedAt // null) == null and (.repliedAt // null) == null) | [.id, (.receivedAt // ""), (if (.mediaPending == true or ((.attachments // []) | length) > 0 or ((.itemTypes // []) | index(2)) != null or (.mediaStatus // "none") != "none") then "1" else "0" end)] | @tsv' "$inbox_file" 2>/dev/null || true)"
  while IFS=$'\t' read -r message_id received_at has_media; do
    [[ -n "$message_id" ]] || continue
    if grep -Fxq "$message_id" "$seen_file"; then
      continue
    fi
    new_ids+=("$message_id")
    [[ "$has_media" == "1" ]] && batch_has_media=1
    received_epoch="$(date -d "$received_at" +%s 2>/dev/null || echo 0)"
    if [[ "$received_epoch" -gt 0 ]]; then
      if [[ "$earliest_epoch" -eq 0 || "$received_epoch" -lt "$earliest_epoch" ]]; then
        earliest_epoch="$received_epoch"
      fi
      if [[ "$received_epoch" -gt "$latest_epoch" ]]; then
        latest_epoch="$received_epoch"
      fi
    fi
  done <<< "$candidates"
fi

new_count="${#new_ids[@]}"
# Completeness-aware quiet window (learned from astrbot_plugin_reply_merge:
# judge whether the user finished instead of fixed wait; heuristic version
# to avoid an LLM call per poll). Complete-looking ending -> shorter wait;
# fragment ending / image without text -> longer wait.
quiet_needed="$QUIET_SECS"
if [[ "$new_count" -gt 0 && -f "$inbox_file" ]]; then
  latest_text="$(jq -r '[.messages[]? | select((.forwardedAt // null) == null and (.repliedAt // null) == null) | (.text // "")] | last // ""' "$inbox_file" 2>/dev/null || echo "")"
  if [[ "$batch_has_media" -eq 1 && -z "$latest_text" ]]; then
    quiet_needed=8
  elif [[ "$latest_text" =~ (然后|还有|就是|而且|但是|因为|所以|，|、|：|:)$ ]]; then
    quiet_needed=10
  elif [[ "$latest_text" =~ (。|？|！|\?|!|…|~)$ || ${#latest_text} -ge 30 ]]; then
    quiet_needed=3
  fi
fi
deferred=0
if [[ "$new_count" -gt 0 && ( "$new_count" -ge 2 || "$batch_has_media" -eq 1 || "$quiet_needed" -gt "$QUIET_SECS" ) && "$latest_epoch" -gt 0 ]]; then
  quiet_age=$((now_epoch - latest_epoch))
  batch_age=$((now_epoch - earliest_epoch))
  if [[ "$quiet_age" -lt "$quiet_needed" && "$batch_age" -lt "$MAX_WAIT_SECS" ]]; then
    deferred=1
  fi
fi

log "poll" "{\"healthy\":$healthy,\"new_messages\":$new_count,\"deferred\":$deferred,\"dry_run\":\"${HATCH_HOOK_DRY_RUN:-0}\"}"

if [[ "$deferred" -eq 1 ]]; then
  silent "batch_debounce" "{\"pending\":$new_count,\"healthy\":$healthy}"
  exit 0
fi

if [[ "$new_count" -gt 0 ]]; then
  new_ids_json="$(printf '%s\n' "${new_ids[@]}" | jq -R . | jq -s .)"
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    attempts_lock_acquire
    printf '%s\n' "${new_ids[@]}" >> "$seen_file"
    # Lease starts at initial wake (attempt 1); rewakes at +150/+180s.
    update_attempts 'reduce $ids[] as $id (.; .[$id] = {attempt:1,lastWakeEpoch:$now,status:"active",noticeTries:0,noticeLastEpoch:0})' \
      --argjson ids "$new_ids_json" || true
    attempts_lock_release
  fi
  detected_at="$(date -u -d "@$now_epoch" +%Y-%m-%dT%H:%M:%SZ)"
  media_pending_json='[]'
  if [[ -f "$inbox_file" ]]; then
    media_pending_json="$(jq -c --argjson ids "$new_ids_json" '[.messages[]? | select(.id as $id | $ids | index($id)) | select(.mediaPending == true) | .id]' "$inbox_file" 2>/dev/null || echo '[]')"
  fi
  latest_message_id="${new_ids[$((new_count - 1))]}"
  # v2.7 平移 QQ 工具预算：批次复杂度（任一 high 则整批 high；旧记录无标签
  # 保守按 high）+ 最近 6 条已回复上下文预注入，worker 不必再读全量 inbox。
  batch_complexity='high'
  recent_context_json='[]'
  if [[ -f "$inbox_file" ]]; then
    batch_complexity="$(jq -r --argjson ids "$new_ids_json" 'if ([.messages[]? | select(.id as $id | $ids | index($id)) | (.complexity // "high")] | any(. == "high")) then "high" else "low" end' "$inbox_file" 2>/dev/null || echo high)"
    recent_context_json="$(jq -c '[.messages[]? | select(.repliedAt != null) | {text: ((.text // "")[0:300]), replyText: ((.replyText // "")[0:300]), quote: ((.quote.content // null) | if . == null then null else .[0:300] end)}] | .[-6:]' "$inbox_file" 2>/dev/null || echo '[]')"
  fi
  payload="$(jq -cn --argjson message_ids "$new_ids_json" --argjson media_pending_ids "$media_pending_json" --arg detected_at "$detected_at" --arg latest_message_id "$latest_message_id" --arg complexity "$batch_complexity" --argjson recent_context "$recent_context_json" '{message_ids:$message_ids,count:($message_ids|length),batch:true,latest_message_id:$latest_message_id,media_pending_ids:$media_pending_ids,detected_at:$detected_at,complexity:$complexity,recent_context:$recent_context}')"
  wake "new_wechat_message" "$payload"
  exit 0
fi

# Lease rewake (2026-12-27, #007 c): seen/attempts are written before
# wake, so a host restart killing the worker must not swallow the
# batch. Per-id lease: attempt1 initial, rewake attempt2 at +150s,
# attempt3 at +180s more, then failed + deterministic notice (below).
# Lease activity = max(last wake, claim forwardedAt, progressAt), so a
# live long task that sent progress is not rewoken/failed under it.
# Legacy ids without an attempts entry count as attempt1 from receipt.
# NOTE: receivedAt has fractional seconds; strip before fromdateiso8601
# (the old one-shot rewake silently never matched because of this).
# Daemon-restart backlog is covered here too: unseen ids take the new
# path above, seen-but-unreplied ids are rewoken by lease expiry.
if [[ -f "$inbox_file" && -f "$attempts_file" ]]; then
  rewake_plan="$(jq -c --slurpfile inbox "$inbox_file" --argjson now "$now_epoch" '
    def epoch: if . == null or . == "" then 0
               else (sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch 0) end;
    . as $attempts
    | [ ($inbox[0].messages // [])[]
        | select((.repliedAt // null) == null)
        | .id as $id
        | ($attempts[$id] // {attempt:1,lastWakeEpoch:(.receivedAt|epoch),status:"active",noticeTries:0,noticeLastEpoch:0}) as $a
        | {id:$id, receivedEpoch:(.receivedAt|epoch),
           attempt:($a.attempt // 1), status:($a.status // "active"),
           noticeTries:($a.noticeTries // 0), noticeLastEpoch:($a.noticeLastEpoch // 0),
           activity:([($a.lastWakeEpoch // 0), (.forwardedAt|epoch), (.progressAt|epoch)] | max)}
      ] as $live
    | {
        rewake: ([ $live[] | select(.status == "active")
                   | select((.attempt == 1 and $now - .activity >= 150)
                         or (.attempt == 2 and $now - .activity >= 180))
                   | {id, attempt:(.attempt + 1), receivedEpoch} ]
                 | sort_by(.receivedEpoch) | .[0:5]),
        failed: ([ $live[] | select(.status == "active" and .attempt >= 3 and $now - .activity >= 180)
                   | {id, receivedEpoch} ]
                 | sort_by(.receivedEpoch) | .[0:5]),
        noticeRetry: ([ $live[] | select(.status == "failed" and .noticeTries < 3 and $now - .noticeLastEpoch >= 1800)
                        | {id, receivedEpoch} ]
                      | sort_by(.receivedEpoch) | .[0:5])
      }' "$attempts_file" 2>/dev/null || echo '{"rewake":[],"failed":[],"noticeRetry":[]}')"
  rewake_count="$(jq -r '.rewake | length' <<< "$rewake_plan")"
  failed_count="$(jq -r '.failed | length' <<< "$rewake_plan")"
  notice_retry_count="$(jq -r '.noticeRetry | length' <<< "$rewake_plan")"
  if [[ "$rewake_count" -gt 0 || "$failed_count" -gt 0 || "$notice_retry_count" -gt 0 ]]; then
    log "rewake_plan" "{\"rewake\":$rewake_count,\"failed\":$failed_count,\"notice_retry\":$notice_retry_count,\"dry_run\":\"${HATCH_HOOK_DRY_RUN:-0}\"}"
  fi
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" && "$rewake_count" -gt 0 ]]; then
    attempts_lock_acquire
    update_attempts 'reduce $plan.rewake[] as $r (.; .[$r.id] = {attempt:$r.attempt,lastWakeEpoch:$now,status:"active",noticeTries:0,noticeLastEpoch:0})' \
      --argjson plan "$rewake_plan" || true
    attempts_lock_release
    ids_json="$(jq -c '[.rewake[].id]' <<< "$rewake_plan")"
    attempts_json="$(jq -c '[.rewake[] | {(.id): .attempt}] | add // {}' <<< "$rewake_plan")"
    latest_message_id="$(jq -r '.rewake[-1].id' <<< "$rewake_plan")"
    detected_at="$(date -u -d "@$now_epoch" +%Y-%m-%dT%H:%M:%SZ)"
    media_pending_json="$(jq -c --argjson ids "$ids_json" '[.messages[]? | select(.id as $id | $ids | index($id)) | select(.mediaPending == true) | .id]' "$inbox_file" 2>/dev/null || echo '[]')"
    batch_complexity="$(jq -r --argjson ids "$ids_json" 'if ([.messages[]? | select(.id as $id | $ids | index($id)) | (.complexity // "high")] | any(. == "high")) then "high" else "low" end' "$inbox_file" 2>/dev/null || echo high)"
    recent_context_json="$(jq -c '[.messages[]? | select(.repliedAt != null) | {text: ((.text // "")[0:300]), replyText: ((.replyText // "")[0:300]), quote: ((.quote.content // null) | if . == null then null else .[0:300] end)}] | .[-6:]' "$inbox_file" 2>/dev/null || echo '[]')"
    payload="$(jq -cn --argjson message_ids "$ids_json" --argjson attempts "$attempts_json" --argjson media_pending_ids "$media_pending_json" --arg detected_at "$detected_at" --arg latest_message_id "$latest_message_id" --arg complexity "$batch_complexity" --argjson recent_context "$recent_context_json" '{message_ids:$message_ids,count:($message_ids|length),batch:true,stale_retry:true,attempts:$attempts,latest_message_id:$latest_message_id,media_pending_ids:$media_pending_ids,detected_at:$detected_at,complexity:$complexity,recent_context:$recent_context}')"
    wake "new_wechat_message" "$payload"
    exit 0
  fi
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" && $((failed_count + notice_retry_count)) -gt 0 ]]; then
    notice_ids_json="$(jq -c '[.failed[].id, .noticeRetry[].id] | unique' <<< "$rewake_plan")"
    attempts_lock_acquire
    # Mark failed + count the notice try BEFORE sending: a crash here
    # retries after 1800s (max 3 tries), never spams every poll.
    update_attempts 'reduce $ids[] as $id (.; .[$id] = ((.[$id] // {attempt:3,lastWakeEpoch:$now}) + {status:"failed",noticeTries:((.[$id].noticeTries // 0) + 1),noticeLastEpoch:$now}))' \
      --argjson ids "$notice_ids_json" || true
    attempts_lock_release
    notice_count="$(jq -r 'length' <<< "$notice_ids_json")"
    notice_id_list="$(jq -r 'join(", ")' <<< "$notice_ids_json")"
    notice_text="⚠️ 微信消息处理失败提示：有 ${notice_count} 条消息经 3 次唤醒仍未回复，已标记失败，不再自动重试。消息 id：${notice_id_list}。请 Master 在主对话让 Neko 查看处理。"
    notice_sent=0
    if [[ -n "${WECHAT_BRIDGE_SEND_CMD:-}" ]]; then
      timeout 30 "$WECHAT_BRIDGE_SEND_CMD" "$notice_text" >/dev/null 2>&1 && notice_sent=1
    else
      (cd "$project_dir" && timeout 30 /usr/bin/node src/cli.mjs send "$notice_text" >/dev/null 2>&1) && notice_sent=1
    fi
    attempts_lock_acquire
    if [[ "$notice_sent" -eq 1 ]]; then
      update_attempts 'reduce $ids[] as $id (.; if .[$id] then .[$id].status = "failed_notified" else . end)' \
        --argjson ids "$notice_ids_json" || true
    else
      update_attempts 'reduce $ids[] as $id (.; if .[$id] and (.[$id].noticeTries // 0) >= 3 then .[$id].status = "failed_notice_gaveup" else . end)' \
        --argjson ids "$notice_ids_json" || true
    fi
    attempts_lock_release
    log "rewake_failed_notice" "{\"count\":$notice_count,\"sent\":$notice_sent}"
    ledger "rewake_failed_notice" "count=${notice_count} sent=${notice_sent} ids=${notice_id_list}"
  fi
fi

if [[ "$healthy" -ne 1 ]]; then
  now_epoch="$(date +%s)" 
  last_wake=0
  if [[ -f "$cooldown_file" ]]; then
    last_wake="$(cat "$cooldown_file" 2>/dev/null || echo 0)"
  fi
  if [[ "$last_wake" =~ ^[0-9]+$ && $((now_epoch - last_wake)) -lt 1800 ]]; then
    silent "listener_unhealthy_cooldown" '{}'
  fi
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    printf '%s\n' "$now_epoch" > "$cooldown_file"
  fi
  wake "listener_unhealthy" '{"service":"wechat-ilink-bridge"}'
fi

silent "no_new_wechat_message" "{\"healthy\":$healthy}"