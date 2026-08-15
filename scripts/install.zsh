#!/bin/zsh

set -euo pipefail

project_root="${0:A:h:h}"
runtime_dir="${CODEX_IMAGE_GUARDIAN_RUNTIME_DIR:-${HOME:?HOME is not set}/.codex/image-guardian}"
launch_agents_dir="${CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR:-${HOME:?HOME is not set}/Library/LaunchAgents}"
launchctl_bin="${CODEX_IMAGE_GUARDIAN_LAUNCHCTL:-/bin/launchctl}"
plist_source="$project_root/launchd/org.codex-image-guardian.agent.plist"
plist_target="$launch_agents_dir/org.codex-image-guardian.agent.plist"
plist_staging=""
launch_domain="gui/$(/usr/bin/id -u)"
launch_label="org.codex-image-guardian.agent"

cleanup_staging_plist() {
  if [[ -n "$plist_staging" ]]; then
    /bin/rm -f "$plist_staging"
  fi
}

trap cleanup_staging_plist EXIT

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

if (( $# > 1 )); then
  /usr/bin/printf '用法：%s [--dry-run]\n' "$0" >&2
  exit 2
fi
if (( $# == 1 )) && [[ "$1" != "--dry-run" ]]; then
  /usr/bin/printf '用法：%s [--dry-run]\n' "$0" >&2
  exit 2
fi

if (( $# == 1 )); then
  /usr/bin/printf '将安装运行文件到：%s/app\n' "$runtime_dir"
  /usr/bin/printf '将安装 LaunchAgent 到：%s\n' "$plist_target"
  exit 0
fi

/usr/bin/plutil -lint "$plist_source"
/bin/mkdir -p "$runtime_dir/app" "$launch_agents_dir"
/bin/chmod 700 "$runtime_dir" "$runtime_dir/app"
plist_staging="$launch_agents_dir/.org.codex-image-guardian.agent.plist.tmp-$$"
/usr/bin/install -m 600 "$plist_source" "$plist_staging"
/usr/bin/plutil -remove ProgramArguments.1 "$plist_staging"
/usr/bin/plutil -insert ProgramArguments.1 \
  -string "$runtime_dir/app/run-guardian.zsh" \
  "$plist_staging"
/usr/bin/plutil -lint "$plist_staging"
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

/usr/bin/install -m 600 "$project_root/src/recover-images.mjs" "$runtime_dir/app/recover-images.mjs"
/usr/bin/install -m 600 "$project_root/src/run-guardian.mjs" "$runtime_dir/app/run-guardian.mjs"
/usr/bin/install -m 700 "$project_root/src/run-guardian.zsh" "$runtime_dir/app/run-guardian.zsh"
/bin/chmod 644 "$plist_staging"
/bin/mv -f "$plist_staging" "$plist_target"
plist_staging=""
"$launchctl_bin" bootstrap "$launch_domain" "$plist_target"

/usr/bin/printf 'Codex 历史图片守护任务已安装并启动。\n'
