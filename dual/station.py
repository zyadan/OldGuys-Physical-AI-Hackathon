"""One parked RUA 0.2.7 controller, two serial-bound SO-101s and one Viewer."""
import argparse
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time

from dual.arm_layout import STATION_SERIAL as SERIAL, check_profile, read_pair
from dual.rua_routes import request

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / "hardware-local"
RUA = LOCAL / "rua-0.2.7"
SOURCE = RUA / "source"
REGISTRY = LOCAL / "registered"
SERVER = RUA / "source-bin/hebbian-rua-server"
PROFILES = {"ze": "ze.toml", "hi": "pair-hi.toml"}


def hardware_ports():
    read_pair(LOCAL / "pair.toml")
    ports = {}
    for name, profile in PROFILES.items():
        cfg = check_profile(REGISTRY / profile, name, combined=True)
        serial = SERIAL[name]
        cal = REGISTRY / "robots/so_follower" / f"so101_{serial}.json"
        original = ROOT / "so101/arms" / serial / "calibration.json"
        if json.loads(cal.read_bytes()) != json.loads(original.read_bytes()):
            raise ValueError(f"{name} calibration differs from the adapter registry")
        ports[name] = cfg["feetech"]["ports"]["arm"]
    return ports


def prepare(directory, simulation):
    """Seed only a parked selection. Every live binding gets an explicit base pose."""
    arms = {}
    for name, profile in PROFILES.items():
        arms[name] = dict(source="profile", profile_arm="arm",
                          profile="so101-sim-only-no-real-arm" if simulation else profile,
                          base_pose=dict(position_meters=[0, 0, 0], yaw_radians=0))
    mode = "stand_in" if simulation else "hardware"
    record = dict(controller="main", revision=1, provisioning=dict(deployment=dict(mode=mode), arms=arms))
    parked = dict(revision=1, configuration=dict(parked=True, arms={"hi": {}}),
                  verified_revision=None, verified_configuration=None)
    (directory / "controllers").mkdir()
    (directory / "main.json").write_text(json.dumps(parked))
    (directory / "controllers/main.json").write_text(json.dumps(record))


def wait_for(child, port, path):
    for _ in range(120):
        if child.poll() is not None:
            raise RuntimeError(f"Service on {port} exited. Check the station logs.")
        try:
            return request(port, path)
        except (OSError, RuntimeError):
            time.sleep(.15)
    raise TimeoutError(f"Service on {port} did not respond")


def run(action):
    os.umask(0o077)
    simulation = action == "demo"
    api, media, viewer, preview, live = (19028, 19029, 19030, 19031, 17880) if simulation else (18994, 18995, 18997, 18996, 7880)
    ports = {} if simulation else hardware_ports()
    work = Path(tempfile.mkdtemp(dir=RUA, prefix="demo-" if simulation else "station-"))
    print("Station logs", work, flush=True)
    prepare(work, simulation)
    data = work if simulation else RUA / "ze"
    env = {k: v for k, v in os.environ.items() if k in ("TMPDIR", "HOME", "LANG", "PATH", "USER")}
    env.update(HF_LEROBOT_CALIBRATION=str(REGISTRY), RUA_API_URL=f"http://127.0.0.1:{api}",
               RUA_WORKSPACE_DATABASE=str(data / "workspaces.sqlite3"))
    opts = ["--config", ROOT / "so101/rua027/server.json", "--configuration-directory", work,
            "--profile-directory", SOURCE / "robots", "--recordings-directory", data / "recordings",
            "--http-address", f"127.0.0.1:{api}", "--media-address", f"127.0.0.1:{media}", "--no-recording"]
    if action == "check":
        result = subprocess.check_output([SERVER, "check-setup", *opts], env=env, cwd=SOURCE)
        assert set(json.loads(result)["groups"]["main"]["arms"]) == set(SERIAL)
        print("Both hardware profiles and calibration copies verified. No USB access.")
        return

    for port in (api, media, viewer, preview, live, live+1):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                raise RuntimeError(f"Port {port} already in use. Leave the existing service intact.")
    capture = RUA / "camera"
    if not simulation:
        swift = ROOT / "so101/rua027/camera.swift"
        if not capture.exists() or capture.stat().st_mtime < swift.stat().st_mtime:
            subprocess.run(["swiftc", swift, "-o", capture], check=True)
    children = {}
    def launch(name, cmd, cwd=ROOT, **extra):
        with (work / f"{name}.log").open("w") as stream:
            child = subprocess.Popen(cmd, cwd=cwd, env={**env, **extra}, stdin=subprocess.DEVNULL,
                                     stdout=stream, stderr=subprocess.STDOUT)
        children[name] = child
        (work / f"{name}.pid").write_text(str(child.pid))
        return child

    # Private, per-launch credentials. Never pass management credentials to agents.
    token = secrets.token_hex(32)
    key, secret = secrets.token_hex(10), secrets.token_hex(32)
    config = work / "local.yaml"
    config.write_text(f"port: {live}\nrtc:\n  tcp_port: {live+1}\n  udp_port: {live+2}\nkeys:\n  {key}: {secret}\n")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        lk = launch("livekit", ["livekit-server", "--bind", "127.0.0.1", "--config", config])
        wait_for(lk, live, "/")
        config.unlink()
        server = launch("server", [SERVER, "serve", *opts], SOURCE, RUA_MANAGEMENT_TOKEN=token,
                        LIVEKIT_API_KEY=key, LIVEKIT_API_SECRET=secret, LIVEKIT_URL=f"ws://127.0.0.1:{live}")
        wait_for(server, api, "/v1/robots")
        if not simulation:
            camera = launch("preview", [sys.executable, "-m", "dual.pair_view", "--station"],
                            SO101_CAPTURE=str(capture), PYTHONPATH=str(RUA / "depth-deps"))
            wait_for(camera, preview, "/devices")
            for role in ("left_wrist", "overview", "right_wrist"):
                launch(role, [sys.executable, "-m", "dual.publish_405", "--robot", "station", "--camera", role])
        settings = dict(ports=ports, simulation=simulation, preview=preview,
                        spacing=str(data / "hi-world-mm.json"))
        ui = launch("viewer", ["node", "--conditions=development", "--import", "tsx",
                    "examples/typescript/viewer/server/src/main.ts"], SOURCE,
                    AGENT_PORT=str(viewer), AGENT_HOST="127.0.0.1", SO101_STATION=json.dumps(settings),
                    SO101_RGBD="0" if simulation else "1", RUA_MANAGEMENT_TOKEN=token)
        wait_for(ui, viewer, "/api/health")
        print(f"Ready http://127.0.0.1:{viewer}/viewer/#workspace", flush=True)
        while True:
            # A camera or viewer failure must never terminate an active controller.
            for name, child in list(children.items()):
                if child.poll() is not None:
                    print(f"{name} exited, see {name}.log", flush=True)
                    del children[name]
            if "server" not in children:
                raise RuntimeError("Station controller exited")
            time.sleep(2)
    finally:
        config.unlink(missing_ok=True)
        for child in reversed(children.values()):
            if child.poll() is None:
                child.terminate()
        for child in children.values():
            child.wait(timeout=15)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("check", "start", "demo"))
    run(parser.parse_args().action)
