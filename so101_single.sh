#!/bin/zsh
# Single SO-101 only. Keep the viewer separate from the MuJoCo and dual-arm ports.
set -eu
cd "${0:A:h}"
unset OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY
rua_cli="$PWD/hardware-local/registration/.venv/bin/rua"
# macOS Setup stores arm registrations under Application Support.
mac_setup="$HOME/Library/Application Support/so101-setup"
if [[ -z "${SO101_SETUP_DIRECTORY:-}" && -z "${XDG_CONFIG_HOME:-}" && -d "$mac_setup/arms" ]]; then
  export SO101_SETUP_DIRECTORY="$mac_setup"
fi
case "${1:-discover}" in
  discover) exec "$rua_cli" so101-discover ;;
  setup)
    case "${2:-}" in
      stock|soft-gripper-camera) ;;
      *) echo "请选择夹爪型号 stock 或 soft-gripper-camera"; exit 2 ;;
    esac
    exec "$rua_cli" so101 setup --port 18990 --no-auto-connect --model-variant "$2" ;;
  serve)
    [[ -n "${2:-}" ]] || { echo "请提供已标定的 USB 序列号"; exit 2; }
    exec "$rua_cli" serve --so101-serial "$2" --http-address 127.0.0.1:18991 \
      --media-address 127.0.0.1:18992 --local-only-no-remote-cameras ;;
  viewer)
    cd rua
    export HEBBIAN_RUA_SERVER_URL=http://127.0.0.1:18991 AGENT_PORT=18993 AGENT_HOST=127.0.0.1
    exec pnpm start:viewer ;;
  *) echo "用法 ./so101_single.sh discover | setup 型号 | serve 序列号 | viewer"; exit 2 ;;
esac
