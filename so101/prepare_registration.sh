#!/bin/zsh
# Install only the registration CLI. Station control uses RUA 0.2.7.
set -eu
cd "${0:A:h}/.."
dir="$PWD/hardware-local/registration"
mkdir -p "$dir"
if [[ ! -d "$dir/source/.git" ]]; then
  git clone --depth 1 --branch v0.1.14 https://github.com/Hebbian-Robotics/rua.git "$dir/source"
fi
[[ "$(git -C "$dir/source" rev-parse HEAD)" == 753da305ae5d52ee638c3347be9472d803dfc3db ]] || exit 1
UV_PROJECT_ENVIRONMENT="$dir/.venv" uv sync --locked --project "$dir/source/examples/mujoco_sim"
