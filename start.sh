#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$ROOT_DIR/backend"
FRONTEND_DIR="$ROOT_DIR/frontend"

BACKEND_PORT="${BACKEND_PORT:-${PORT:-8000}}"
BACKEND_HOST="${BACKEND_HOST:-${HOST:-127.0.0.1}}"
FRONTEND_PORT="${FRONTEND_PORT:-5173}"
FRONTEND_HOST="${FRONTEND_HOST:-127.0.0.1}"

UVICORN_BIN="$BACKEND_DIR/.venv/bin/uvicorn"
BACKEND_PID_FILE="$BACKEND_DIR/.askflow-backend.pid"
FRONTEND_PID_FILE="$FRONTEND_DIR/.askflow-frontend.pid"
BACKEND_LOG="$BACKEND_DIR/logs/uvicorn.log"
FRONTEND_LOG="$FRONTEND_DIR/logs/vite.log"

if ! command -v lsof >/dev/null 2>&1; then
  echo "缺少 lsof，无法安全检查服务端口。" >&2
  exit 1
fi
if ! command -v bun >/dev/null 2>&1; then
  echo "找不到 Bun，请先安装 Bun 并确保 bun 在 PATH 中。" >&2
  exit 1
fi
if [[ ! -x "$UVICORN_BIN" ]]; then
  echo "后端环境不存在：$UVICORN_BIN" >&2
  echo "请先按 README 安装后端依赖。" >&2
  exit 1
fi
if [[ ! -x "$FRONTEND_DIR/node_modules/.bin/vite" ]]; then
  echo "前端依赖不存在：$FRONTEND_DIR/node_modules/.bin/vite" >&2
  echo "请先在 frontend 目录执行 bun install。" >&2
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

ensure_service() {
  local service="$1"
  local port="$2"
  local expected_dir="$3"
  local found_pid=""
  local pid matched_pid

  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    if ! matched_pid="$(matching_project_pid "$pid" "$expected_dir" "$service")"; then
      echo "端口 $port 正被其他程序占用（PID $pid），为避免误停进程，未启动服务。" >&2
      return 1
    fi
    found_pid="$matched_pid"
  done < <(listener_pids "$port")

  if [[ -n "$found_pid" ]]; then
    echo "$service 已在运行：http://127.0.0.1:$port (PID $found_pid)"
    return 0
  fi

  return 2
}

assert_service_available() {
  local service="$1"
  local port="$2"
  local expected_dir="$3"
  local pid

  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    if ! matching_project_pid "$pid" "$expected_dir" "$service" >/dev/null; then
      echo "端口 $port 正被其他程序占用（PID $pid），为避免启动到错误端口，未启动服务。" >&2
      return 1
    fi
  done < <(listener_pids "$port")
}

wait_for_service() {
  local service="$1"
  local port="$2"
  local expected_dir="$3"
  local log_file="$4"
  local launch_pid="$5"
  local pids pid matched_pid

  for _ in $(seq 1 50); do
    pids="$(listener_pids "$port")"
    if [[ -n "$pids" ]]; then
      while IFS= read -r pid; do
        [[ -n "$pid" ]] || continue
        if ! matched_pid="$(matching_project_pid "$pid" "$expected_dir" "$service")"; then
          echo "端口 $port 被其他程序占用，$service 未能启动。" >&2
          return 1
        fi
      done <<< "$pids"
      echo "$service 已启动：http://127.0.0.1:$port (PID $launch_pid)"
      echo "日志：$log_file"
      return 0
    fi
    if ! kill -0 "$launch_pid" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done

  echo "$service 未能在端口 $port 启动，最近日志如下：" >&2
  tail -n 30 "$log_file" >&2 || true
  return 1
}

mkdir -p "$BACKEND_DIR/logs" "$FRONTEND_DIR/logs"

# 两个端口都确认可用后再启动，避免只启动一半服务。
assert_service_available backend "$BACKEND_PORT" "$BACKEND_DIR"
assert_service_available frontend "$FRONTEND_PORT" "$FRONTEND_DIR"

if ensure_service backend "$BACKEND_PORT" "$BACKEND_DIR"; then
  :
else
  status=$?
  if [[ "$status" -ne 2 ]]; then
    exit "$status"
  fi
  cd "$BACKEND_DIR"
  PYTHONDONTWRITEBYTECODE=1 nohup "$UVICORN_BIN" main:app --host "$BACKEND_HOST" --port "$BACKEND_PORT" \
    >> "$BACKEND_LOG" 2>&1 < /dev/null &
  backend_pid=$!
  printf '%s\n' "$backend_pid" > "$BACKEND_PID_FILE"
  wait_for_service backend "$BACKEND_PORT" "$BACKEND_DIR" "$BACKEND_LOG" "$backend_pid"
fi

if ensure_service frontend "$FRONTEND_PORT" "$FRONTEND_DIR"; then
  :
else
  status=$?
  if [[ "$status" -ne 2 ]]; then
    exit "$status"
  fi
  cd "$FRONTEND_DIR"
  nohup bun run vite --host "$FRONTEND_HOST" --port "$FRONTEND_PORT" \
    >> "$FRONTEND_LOG" 2>&1 < /dev/null &
  frontend_pid=$!
  printf '%s\n' "$frontend_pid" > "$FRONTEND_PID_FILE"
  wait_for_service frontend "$FRONTEND_PORT" "$FRONTEND_DIR" "$FRONTEND_LOG" "$frontend_pid"
fi

echo "前后端服务已就绪：前端 http://$FRONTEND_HOST:$FRONTEND_PORT，后端 http://$BACKEND_HOST:$BACKEND_PORT"
