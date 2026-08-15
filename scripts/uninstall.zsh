#!/bin/zsh

set -euo pipefail

runtime_dir="${CODEX_IMAGE_GUARDIAN_RUNTIME_DIR:-${HOME:?HOME is not set}/.codex/image-guardian}"
launch_agents_dir="${CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR:-${HOME:?HOME is not set}/Library/LaunchAgents}"
launchctl_bin="${CODEX_IMAGE_GUARDIAN_LAUNCHCTL:-/bin/launchctl}"
plist_target="$launch_agents_dir/org.codex-image-guardian.agent.plist"
launch_domain="gui/$(/usr/bin/id -u)"
launch_label="org.codex-image-guardian.agent"

guardian_service_is_loaded() {
  local guardian_print_error
  local guardian_print_status
  guardian_print_error="$("$launchctl_bin" print "$launch_domain/$launch_label" 2>&1 >/dev/null)"
  guardian_print_status=$?
  if (( guardian_print_status == 0 )); then
    return 0
  fi
  if [[ "$guardian_print_error" == *"Could not find service"* ]]; then
    return 1
  fi
  /usr/bin/printf '%s\n' "$guardian_print_error" >&2
  return "$guardian_print_status"
}

guardian_loaded=0
if guardian_service_is_loaded; then
  guardian_loaded=1
else
  guardian_service_status=$?
  if (( guardian_service_status != 1 )); then
    exit "$guardian_service_status"
  fi
fi

if (( guardian_loaded == 1 )); then
  "$launchctl_bin" bootout "$launch_domain/$launch_label"
fi

/bin/rm -f \
  "$plist_target" \
  "$runtime_dir/app/recover-images.mjs" \
  "$runtime_dir/app/run-guardian.mjs" \
  "$runtime_dir/app/run-guardian.zsh"
/bin/rmdir "$runtime_dir/app" 2>/dev/null || true

/usr/bin/printf '后台任务及运行代码已移除；图片归档已保留在：%s/archive\n' "$runtime_dir"
