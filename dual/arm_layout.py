"""Physical SO-101 roles. The Step 3 single-arm SDK calls ran 'arm'."""
from pathlib import Path
import tomllib
import os

BY_SIDE = {"left": "ze", "right": "ran"}
SERIAL = {"ze": os.getenv("ZE_SERIAL", "SET_ZE_SERIAL"), "ran": os.getenv("RAN_SERIAL", "SET_RAN_SERIAL")}
VARIANT = {"ze": "stock", "ran": "soft-gripper-camera"}
WRIST = {name: f"{side}_wrist" for side, name in BY_SIDE.items()}
# The independent Step 3 server is pinned to ran. Never alias it to hi.
STATION_BY_SIDE = {"left": "ze", "right": "hi"}
STATION_SERIAL = {"ze": SERIAL["ze"], "hi": os.getenv("HI_SERIAL", "SET_HI_SERIAL")}
STATION_WRIST = {name: f"{side}_wrist" for side, name in STATION_BY_SIDE.items()}
RAN_PROFILE = "so101-" + SERIAL["ran"]
RAN_PORT = 8792


def read_pair(path, *, station=True):
    names = STATION_BY_SIDE if station else BY_SIDE
    serials = STATION_SERIAL if station else SERIAL
    pair = tomllib.loads(Path(path).read_text())
    for side, name in names.items():
        info = pair.get(side, {})
        if (info.get("name"), info.get("serial"), info.get("variant")) != (
            name, serials[name], "stock" if side == "left" else "soft-gripper-camera"
        ):
            raise ValueError(f"Expected {side} = {name} ({serials[name]}). Check pair.toml before registration.")
    return pair


def check_profile(path, name, *, combined=False):
    cfg = tomllib.loads(Path(path).read_text())
    serial = STATION_SERIAL[name] if name == "hi" else SERIAL[name]
    bus = cfg["feetech"]
    expected = RAN_PROFILE if name == "ran" and not combined else "so101-bimanual-hardware"
    if (cfg["name"] != expected
            or bus["calibration_ids"] != {"arm": "so101_" + serial}
            or not bus["ports"]["arm"].startswith("/dev/cu.usbmodem" + serial)
            or bus["motor_ids"] != [1, 2, 3, 4, 5] or bus["gripper_motor_id"] != 6
            or ("so101-soft-gripper-camera-assembly" in cfg["extends"]) != (name in ("ran", "hi"))):
        raise ValueError(f"Wrong device or gripper in {path}")
    return cfg
