#!/bin/zsh

set -u

guardian_node="${CODEX_IMAGE_GUARDIAN_NODE:-/opt/homebrew/opt/node@24/bin/node}"
guardian_runtime_dir="${CODEX_IMAGE_GUARDIAN_RUNTIME_DIR:-${HOME:?HOME is not set}/.codex/image-guardian}"
guardian_module="$guardian_runtime_dir/app/run-guardian.mjs"
guardian_error_log="$guardian_runtime_dir/last-error.log"

write_startup_error() {
  local guardian_error_message="$1"
  local guardian_temporary_log="${guardian_error_log}.tmp-$$"
  local guardian_timestamp
  guardian_timestamp="$(/bin/date -u +"%Y-%m-%dT%H:%M:%SZ")"
  /bin/mkdir -p "$guardian_runtime_dir"
  {
    /usr/bin/printf '%s\n' '{'
    /usr/bin/printf '  "error": "%s",\n' "$guardian_error_message"
    /usr/bin/printf '  "finishedAt": "%s",\n' "$guardian_timestamp"
    /usr/bin/printf '%s\n' '  "ok": false' '}'
  } > "$guardian_temporary_log"
  /bin/chmod 600 "$guardian_temporary_log"
  /bin/mv -f "$guardian_temporary_log" "$guardian_error_log"
}

if [[ ! -x "$guardian_node" ]]; then
  write_startup_error "Node.js 可执行文件不存在"
  exit 127
fi

if [[ ! -f "$guardian_module" ]]; then
  write_startup_error "守护程序模块不存在"
  exit 66
fi

exec "$guardian_node" "$guardian_module"
