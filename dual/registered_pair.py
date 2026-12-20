"""Prepare local RUA profiles from two saved registrations, without opening serial ports."""
import json
import math
import os
from pathlib import Path
import subprocess
import shutil
import tomllib
import xml.etree.ElementTree as ET

from dual.arm_layout import BY_SIDE, STATION_BY_SIDE, RAN_PROFILE, read_pair

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / "hardware-local"
RUA = ROOT / "hardware-local/registration/.venv/bin/rua"
JOINTS = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")


def stock_camera_model():
    """Keep stock jaws and TCP. Assume the same wrist mounting transform as ran."""
    source = ROOT / "rua/robots/so101/model"
    dest = LOCAL / "registered/stock-camera"
    dest.mkdir(parents=True, exist_ok=True)
    stock = ET.parse(source / "robot.urdf")
    soft = ET.parse(source / "robot-soft-gripper-camera.urdf")
    parts = [node for node in soft.getroot() if node.get("name", "").startswith("wrist_camera_")]
    if len(parts) != 4 or any(node.get("type") != "fixed" for node in parts if node.tag == "joint"):
        raise ValueError("腕部相机装配结构不匹配")
    stock.getroot().extend(parts)
    for mesh in stock.findall(".//mesh"):
        name = mesh.attrib["filename"]
        target = dest / name
        target.parent.mkdir(exist_ok=True)
        if not target.exists() or target.stat().st_mtime_ns != (source / name).stat().st_mtime_ns:
            shutil.copy2(source / name, target)
    path = dest / "robot.urdf"
    stock.write(path, encoding="utf-8", xml_declaration=True)
    return path


def profile(info, device, *, single_ran=False):
    name = info["name"]
    if device["status"] != "registered":
        raise ValueError(f"{name} 尚未保存标定")
    directory = Path(device["directory"])
    setup = tomllib.loads((directory / "setup.toml").read_text())
    calibration = (directory / "calibration.json").read_bytes()
    motors = json.loads(calibration)
    serial = info["serial"]
    if setup["serial"] != serial or device["controller"]["serial"] != serial or setup["model_variant"] != info["variant"]:
        raise ValueError(f"{name} 序列号或夹爪型号不匹配")
    ids = [setup["motor_ids"][key] for key in JOINTS]
    if sorted(ids) != list(range(1, 7)) or any(
        motors[k]["id"] != i or motors[k]["range_min"] >= motors[k]["range_max"]
        for k, i in zip(JOINTS, ids)
    ):
        raise ValueError(f"{name} 电机映射或行程异常")
    base = ["so101"]
    if info["variant"] == "soft-gripper-camera":
        base.append("so101-soft-gripper-camera-assembly")
    elif info["variant"] != "stock":
        raise ValueError("未知夹爪")
    alignment = setup["alignment"]
    grip = setup["gripper"]
    encode = lambda value: json.dumps(value, allow_nan=False)
    robot = RAN_PROFILE if single_ran else "so101-bimanual-hardware"
    lines = [f"extends = {encode(base)}", f"name = {encode(robot)}",
             "[feetech]", 'ports = { arm = ' + encode(device["controller"]["port"]) + ' }',
             'calibration_ids = { arm = ' + encode("so101_" + serial) + ' }',
             f"motor_ids = {ids[:5]}", f"gripper_motor_id = {ids[5]}"]
    if info["variant"] == "stock" and info.get("wrist_camera"):
        lines.insert(2, "urdf = " + encode(str(stock_camera_model())))
    for key in ("joint_signs", "joint_offsets_radians", "gripper_sign", "gripper_offset_radians"):
        lines.append(f"{key} = {encode(alignment[key])}")
    lines.append("[gripper]")
    for key in ("closed_position_radians", "open_position_radians"):
        lines.append(f"{key} = {encode(grip[key])}")
    return "\n".join(lines) + "\n", calibration


def prepare(ze_only=False, ran_only=False, station=False):
    sides = STATION_BY_SIDE if station else BY_SIDE
    pair = read_pair(LOCAL / ("pair.toml" if station else "ran-pair.toml"), station=station)
    devices = json.loads(subprocess.check_output([ROOT / "so101_single.sh", "discover"]))
    arms = {}
    ports = set()
    output = LOCAL / "registered"
    cal = output / "robots/so_follower"
    for side, name in sides.items():
        if (ze_only and name != "ze") or (ran_only and name != "ran"):
            continue
        info = pair[side]
        serial = info["serial"]
        matches = [d for d in devices if d["controller"]["serial"] == serial]
        if len(matches) != 1 or matches[0]["controller"]["port"] in ports:
            raise ValueError(f"{side} 控制板缺失或重复")
        ports.add(matches[0]["controller"]["port"])
        contents, data = profile(info, matches[0], single_ran=ran_only)
        cal.mkdir(parents=True, exist_ok=True)
        (cal / f"so101_{serial}.json").write_bytes(data)
        # The legacy combined server requires a common profile name for both arms.
        path = output / (f"pair-{name}.toml" if side == "right" and not ran_only else f"{name}.toml")
        if name == "ran" and not ran_only:
            single, _ = profile(info, matches[0], single_ran=True)
            (output / "ran.toml").write_text(single)
        if name == "ze" and path.exists():
            old = tomllib.loads(path.read_text())
            new = tomllib.loads(contents)
            if old["feetech"] == new["feetech"] and all(
                old["gripper"].get(k) == v for k, v in new["gripper"].items()
            ):
                for key in ("force_fraction", "contact_dwell_seconds", "position_tolerance_radians"):
                    if key in old["gripper"]:
                        contents += f'{key} = {json.dumps(old["gripper"][key], allow_nan=False)}\n'
        path.write_text(contents)
        subprocess.run([RUA, "config", "--profile", path, "--arm", "arm"],
                       env={**os.environ, "HF_LEROBOT_CALIBRATION": str(output)},
                       check=True, stdout=subprocess.DEVNULL)
        print(side, info["name"], serial, "标定映射及模型配置已检查")
        arms[side] = dict(profile=path.name, profile_arm="arm", calibration_directory=".")
    if ran_only or station:
        return
    if ze_only:
        shutil.copyfile(ROOT / "so101/ze.json", output / "ze.json")
        return
    right = pair["right"]
    xyz = right.get("xyz_mm", [])
    yaw = right.get("yaw_deg")
    if len(xyz) != 3 or yaw is None or not all(map(math.isfinite, [*xyz, yaw])) or not any(xyz):
        raise ValueError("请在 hardware-local/pair.toml 填入实测的右臂 xyz_mm 和 yaw_deg")
    arms["left"]["base_pose"] = dict(position_meters=[0, 0, 0], yaw_radians=0)
    arms["right"]["base_pose"] = dict(position_meters=[v / 1000 for v in xyz], yaw_radians=math.radians(yaw))
    config = dict(arms=arms, controllers=dict(main=dict(arms=list(arms), deployment=dict(mode="hardware"))))
    (output / "server.json").write_text(json.dumps(config, indent=2))


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--ran-only", action="store_true", help="仅生成 ran 的独立配置")
    group.add_argument("--ze-only", action="store_true", help="仅生成 ze 的独立配置")
    group.add_argument("--station", action="store_true", help="Prepare the RUA 0.2.7 dual-arm station profiles")
    args = parser.parse_args()
    try:
        prepare(args.ze_only, args.ran_only, args.station)
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f"未启动双臂服务。{exc}")
