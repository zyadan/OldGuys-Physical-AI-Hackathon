#!/bin/zsh
# Build the pinned RUA server and the station Viewer.
set -eu
umask 077
cd "${0:A:h}/../.."
root=$PWD
base="$root/hardware-local/rua-0.2.7"
mkdir -p "$base"
if [[ -x "$base/cargo/bin/cargo" ]]; then
  export CARGO_HOME="$base/cargo" RUSTUP_HOME="$base/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
export RUSTUP_TOOLCHAIN=1.100.1 CARGO_TARGET_DIR="$base/target"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=6
export CC=clang CXX=clang++ CARGO_NET_GIT_FETCH_WITH_CLI=true
if [[ ! -e "$base/venv/pyvenv.cfg" ]]; then uv venv --python 3.14 "$base/venv"; fi
uv pip install --python "$base/venv/bin/python" 'hebbian-rua==0.2.7' 'livekit==1.4.0' 'pillow==13.0.0' 'numpy==2.5.5'
if [[ "$(uname -s)" == Darwin ]]; then
  # Scope the native RealSense extension to the camera helper.
  uv pip install --python "$base/venv/bin/python" --target "$base/depth-deps" \
    --no-deps --only-binary :all: 'pyrealsense2-macosx==2.56.5'
fi
if [[ ! -e "$base/build-tools/pyvenv.cfg" ]]; then uv venv --python 3.14 "$base/build-tools"; fi
uv pip install --python "$base/build-tools/bin/python" protoc-wheel-0==30.2 cmake==4.5.1 ninja==1.13.2
export PATH="$base/build-tools/bin:$PATH"
tree=source
version=v0.2.7
revision=4ca792086458731f7ed94d0b852c01e07e709439
if [[ ! -e "$base/$tree/.git" ]]; then
  git clone --depth 1 --branch "$version" https://github.com/Hebbian-Robotics/rua.git "$base/$tree"
fi
cd "$base/$tree"
[[ "$(git rev-parse HEAD)" == "$revision" ]] || { echo "Unexpected source version in $PWD"; exit 1; }
"$base/venv/bin/python" -c 'from pathlib import Path; from tooling.rua_dev.robot_assets import prepare_robot_assets; print(len(prepare_robot_assets(Path.cwd())), "verified assets")'
RUA_BUILD_COMMIT="$revision" cargo build --locked -p hebbian-rua-server -p livekit-cameras
mkdir -p "$base/$tree-bin"
for bin in hebbian-rua-server hebbian-rua-media; do
  cp "$CARGO_TARGET_DIR/debug/$bin" "$base/$tree-bin/$bin.new"
  mv "$base/$tree-bin/$bin.new" "$base/$tree-bin/$bin"
done
"$base/$tree-bin/hebbian-rua-server" --version
cp -R "$root/viewer/examples/." "$PWD/examples/"
pnpm install --frozen-lockfile
pnpm build
