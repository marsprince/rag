#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$ROOT_DIR/backend"
FRONTEND_DIR="$ROOT_DIR/frontend"

BACKEND_PORT="${BACKEND_PORT:-${PORT:-8000}}"
FRONTEND_PORT="${FRONTEND_PORT:-5173}"

if ! command -v lsof >/dev/null 2>&1; then
  echo "缺少 lsof，无法安全检查服务端口。" >&2
  exit 1
fi
if ! command -v bun >/dev/null 2>&1; then
  echo "找不到 Bun，请先安装 Bun 并确保 bun 在 PATH 中。" >&2
  exit 1
fi
if [[ ! -x "$BACKEND_DIR/.venv/bin/uvicorn" ]]; then
  echo "后端环境不存在：$BACKEND_DIR/.venv/bin/uvicorn；未停止当前服务。" >&2
  exit 1
fi
if [[ ! -x "$FRONTEND_DIR/node_modules/.bin/vite" ]]; then
  echo "前端依赖不存在：$FRONTEND_DIR/node_modules/.bin/vite；未停止当前服务。" >&2
  exit 1
fi

listener_pids() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | sort -u || true
}

matching_project_pid() {
  local pid="$1"
  local expected_dir="$2"
  local service="$3"
  local candidate="$pid"
  local process_command process_dir parent_pid

  for _ in 1 2 3 4; do
    process_command="$(ps -p "$candidate" -o command= 2>/dev/null || true)"
    process_dir="$(lsof -a -p "$candidate" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
    if [[ "$process_dir" == "$expected_dir" ]]; then
      if [[ "$service" == "backend" && "$process_command" == *uvicorn* && "$process_command" == *main:app* ]]; then
        printf '%s\n' "$candidate"
        return 0
      fi
      if [[ "$service" == "frontend" && "$process_command" == *vite* ]]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    fi

    parent_pid="$(ps -p "$candidate" -o ppid= 2>/dev/null | tr -d ' ' || true)"
    [[ -n "$parent_pid" && "$parent_pid" != "1" && "$parent_pid" != "$candidate" ]] || break
    candidate="$parent_pid"
  done

  return 1
}

assert_port_belongs_to_project() {
  local service="$1"
  local port="$2"
  local expected_dir="$3"
  local pid

  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    if ! matching_project_pid "$pid" "$expected_dir" "$service" >/dev/null; then
      echo "端口 $port 正被其他程序占用（PID $pid），为避免误停进程，未执行重启。" >&2
      return 1
    fi
  done < <(listener_pids "$port")
}

stop_service() {
  local service="$1"
  local port="$2"
  local expected_dir="$3"
  local pid matched_pid

  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    matched_pid="$(matching_project_pid "$pid" "$expected_dir" "$service")"
    echo "正在停止 $service（PID $matched_pid，端口 $port）..."
    kill -TERM "$matched_pid" 2>/dev/null || true
  done < <(listener_pids "$port")

  for _ in $(seq 1 50); do
    if [[ -z "$(listener_pids "$port")" ]]; then
      return 0
    fi
    sleep 0.2
  done

  echo "$service 没有及时退出，端口 $port 仍在使用；未启动新实例。" >&2
  return 1
}

# 先检查两个端口，避免发现外部占用时只停掉一半服务。
assert_port_belongs_to_project backend "$BACKEND_PORT" "$BACKEND_DIR"
assert_port_belongs_to_project frontend "$FRONTEND_PORT" "$FRONTEND_DIR"

stop_service backend "$BACKEND_PORT" "$BACKEND_DIR"
stop_service frontend "$FRONTEND_PORT" "$FRONTEND_DIR"

rm -f "$BACKEND_DIR/.askflow-backend.pid" "$FRONTEND_DIR/.askflow-frontend.pid"
exec "$ROOT_DIR/start.sh"
