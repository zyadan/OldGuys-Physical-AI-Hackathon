#!/bin/zsh
# Board calibration wizard for ran, ze and the fixed D405. `--sim` needs no hardware.
set -eu
cd "${0:A:h}"
deps="$PWD/hardware-local/calib-deps"
[[ -d "$deps/cv2" ]] || { echo "缺少 OpenCV：$deps" >&2; exit 1; }
export PYTHONPATH="$deps:$PWD"
unset OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY GOOGLE_API_KEY RUA_API_TOKEN RUA_MANAGEMENT_TOKEN
exec /opt/homebrew/bin/python3.14 -m calib.app "$@"
