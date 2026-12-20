#!/bin/zsh
# Dignity voice control in the background, without the RUA viewer.
#
#   ./voice.sh start        start it (real arms through RUA), then talk to it at http://localhost:8787
#   ./voice.sh start --sim  the same page and loop on the built-in simulation; nothing moves
#   ./voice.sh start --no-voice   voice off: requests are typed on the page (can be combined with --sim)
#   ./voice.sh stop | restart | status | logs
#
# At start-up the app itself reconnects the RUA controller, re-selects stopped cameras and switches both arms'
# motors on (RUA_AUTO_ENABLE=1 in 1_Voice_Interface/.env), so have both arms resting or supported first.
# The task prompt is read from PROMPT_FILE in that .env; edit the file and run `./voice.sh restart`.
set -eu
cd "${0:A:h}"
app="$PWD/1_Voice_Interface"
run="$PWD/hardware-local/voice"
log="$run/server.log"
pidfile="$run/server.pid"
station_log="$run/station.log"
node="$(command -v node || echo /opt/homebrew/bin/node)"
port="$(sed -n 's/^PORT=\([0-9][0-9]*\).*/\1/p' "$app/.env" 2>/dev/null | tail -1)"
port="${PORT:-${port:-8787}}"
rua="$(sed -n 's/^RUA_API_URL=\(.*\)$/\1/p' "$app/.env" 2>/dev/null | tail -1)"
rua="${RUA_API_URL:-${rua:-http://127.0.0.1:18994}}"
mkdir -p "$run"

running() { [[ -f "$pidfile" ]] && kill -0 "$(<"$pidfile")" 2>/dev/null }

stop() {
  if running; then
    local pid="$(<"$pidfile")"
    kill "$pid" 2>/dev/null || true
    for _ in {1..20}; do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    kill -9 "$pid" 2>/dev/null || true
    echo "已停止（pid $pid）。机械臂保持当前上电状态，RUA station 没有动。"
  else
    echo "没有在运行。"
  fi
  rm -f "$pidfile"
}

status() {
  if running; then echo "语音程序：运行中（pid $(<"$pidfile")），页面 http://localhost:$port"; else echo "语音程序：没有运行"; fi
  if curl -s -m 3 -o /dev/null "$rua/v1/robots"; then
    curl -s -m 3 "$rua/v1/robots" | /usr/bin/python3 -c 'import json,sys
for r in json.load(sys.stdin):
    print("RUA：%s；机械臂 %s；相机 %s" % (r.get("readiness"), ", ".join("%s=%s" % (a["name"], a.get("mode")) for a in r.get("arms", [])), ", ".join(c["name"] for c in r.get("cameras", []) if c.get("available")) or "无"))' 2>/dev/null || echo "RUA：在线"
  else
    echo "RUA：$rua 没有响应"
  fi
}

start() {
  local sim=0 novoice=0 arg
  for arg in "$@"; do
    case "$arg" in
      --sim) sim=1 ;;
      --no-voice) novoice=1 ;;
      "") ;;
      *) echo "不认识的参数：$arg" >&2; exit 1 ;;
    esac
  done
  if running; then echo "已经在运行（pid $(<"$pidfile")）：http://localhost:$port"; return 0; fi
  [[ -x "$node" ]] || { echo "找不到 node" >&2; exit 1; }
  [[ -d "$app/node_modules" ]] || { echo "先在 1_Voice_Interface 里运行 npm ci" >&2; exit 1; }
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "端口 $port 已被别的程序占用：" >&2
    lsof -nP -iTCP:"$port" -sTCP:LISTEN | awk 'NR>1{print "  " $1 " pid " $2}' >&2
    exit 1
  fi
  if (( sim )); then
    echo "仿真模式：不连接 RUA，机械臂不会动。"
  elif ! curl -s -m 3 -o /dev/null "$rua/v1/robots"; then
    echo "RUA station 没有运行，正在启动（日志 $station_log）…"
    nohup ./so101/rua027.sh station start >"$station_log" 2>&1 &
    disown
    for _ in {1..90}; do curl -s -m 2 -o /dev/null "$rua/v1/robots" && break; sleep 1; done
    curl -s -m 3 -o /dev/null "$rua/v1/robots" || { echo "RUA station 90 秒内没有起来，看 $station_log" >&2; tail -5 "$station_log" >&2; exit 1; }
  fi
  : >"$log"
  (
    cd "$app"
    (( sim )) && export ROBOT=mock
    (( novoice )) && export VOICE=off
    PORT="$port" nohup "$node" server/index.js >>"$log" 2>&1 &
    echo $! >"$pidfile"
  )
  local pid="$(<"$pidfile")"
  for _ in {1..40}; do
    curl -s -m 2 -o /dev/null "http://127.0.0.1:$port/api/config" && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  if ! kill -0 "$pid" 2>/dev/null || ! curl -s -m 2 -o /dev/null "http://127.0.0.1:$port/api/config"; then
    echo "启动失败：" >&2
    tail -12 "$log" >&2
    rm -f "$pidfile"
    exit 1
  fi
  grep -E "^\s+(voice|control|planner|prompt|robot) " "$log" || true
  echo
  if (( novoice )); then
    echo "已在后台运行（pid $pid）。页面：http://localhost:$port  （语音已关闭：在页面底部打字下指令）"
  else
    echo "已在后台运行（pid $pid）。页面：http://localhost:$port  （点 “Connect voice” 并允许麦克风；不想用语音就把 “Voice on” 关掉，改为打字）"
  fi
  echo "日志：./voice.sh logs    停止：./voice.sh stop"
}

case "${1:-}" in
  start) start "${@:2}" ;;
  stop) stop ;;
  restart) stop; start "${@:2}" ;;
  status) status ;;
  logs) exec tail -n 60 -f "$log" ;;
  *) echo "用法：$0 start [--sim] [--no-voice] | stop | restart [--sim] [--no-voice] | status | logs"; exit 1 ;;
esac
