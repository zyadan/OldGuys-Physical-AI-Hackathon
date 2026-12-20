#!/bin/zsh
# Local RUA v0.2.7.
set -eu
umask 077
cd "${0:A:h}/.."
root=$PWD
install="$root/hardware-local/rua-0.2.7"
data="$install/ze"
source_dir="$install/source"
server="$install/source-bin/hebbian-rua-server"
export HF_LEROBOT_CALIBRATION="$root/hardware-local/registered"
export RUA_API_URL=http://127.0.0.1:18994
export RUA_WORKSPACE_DATABASE="$data/workspaces.sqlite3"
unset OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY GOOGLE_API_KEY
unset RUA_API_TOKEN RUA_ROBOT HEBBIAN_RUA_BEARER_COMMAND RUA_MANAGEMENT_TOKEN
unset RUA_CONFIGURATION_DATABASE_URL RUA_CONFIGURATION_NAMESPACE RUA_HISTORY_DATABASE_URL
unset RUA_WORKSPACE_OIDC_CONFIG RUA_REQUIRE_CONTROLLER_MEMBERSHIP HEBBIAN_LIVEKIT_ROOM
case "${1:-check}" in
  stereo-bind)
    shift
    exec "$install/venv/bin/python" -m dual.rua_stereo "$@" ;;
  station)
    exec "$install/venv/bin/python" -m dual.station "${2:-start}" ;;
  check|serve)
    [[ -x "$server" ]] || { echo 'Build RUA with ./so101/rua027/build.sh first.'; exit 1; }
    mkdir -p "$data/configuration-by-name/controllers"
    "$install/venv/bin/python" -c 'from dual.arm_layout import check_profile; check_profile("hardware-local/registered/ze.toml", "ze")'
    template="$root/so101/rua027/configuration/controllers/main.json"
    record="$data/configuration-by-name/controllers/main.json"
    [[ -e "$record" ]] || cp -n "$template" "$record"
    cmp "$template" "$record" || { echo "Unexpected controller record: $record"; exit 1; }
    opts=(--config "$root/so101/rua027/server.json" --configuration-directory "$data/configuration-by-name"
          --profile-directory "$source_dir/robots" --recordings-directory "$data/recordings"
          --http-address 127.0.0.1:18994 --media-address 127.0.0.1:18995 --no-recording)
    if [[ "${1:-check}" == check ]]; then
      exec "$server" check-setup "${opts[@]}"
    fi
    export LIVEKIT_URL=ws://127.0.0.1:7880
    : "${LIVEKIT_API_KEY:?Set the local LiveKit credentials}"
    : "${LIVEKIT_API_SECRET:?Set the local LiveKit credentials}"
    curl -fsS --max-time 2 http://127.0.0.1:7880/ >/dev/null
    exec "$server" serve "${opts[@]}" ;;
  viewer)
    export AGENT_HOST=127.0.0.1 AGENT_PORT=18997
    cd "$source_dir"
    exec pnpm start:viewer ;;
  overview|wrist)
    exec "$install/venv/bin/python" -m dual.publish_405 --camera "$1" --wrist-label "${ZE_WRIST_LABEL:-USB相机}" ;;
  cli) shift; exec "$install/venv/bin/rua" "$@" ;;
  *) echo "Usage: $0 station [check|demo|start]|stereo-bind REPORT --confirm-physical|check|serve|viewer|overview|wrist|cli ..."; exit 2 ;;
esac
