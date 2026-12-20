"""Read-only two-view measurements in hi base_link. Never accepts model-provided calibration."""
import base64
from dataclasses import dataclass
import io
import json
import math
from pathlib import Path
import secrets
from threading import Lock
import time
from uuid import UUID
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image

from dual.arm_layout import STATION_SERIAL as SERIAL, STATION_WRIST as WRIST
from dual.rua_routes import request
from skills.stereo_point import IDENTITY, compose, inverse, lens, locate, rigid, transform, vector

LOCAL = Path(__file__).resolve().parents[1] / "hardware-local"
ACTIVE = LOCAL / "registered/stereo.json"
URDF = {
    "ze": LOCAL / "registered/stock-camera/robot.urdf",
    "hi": LOCAL / "rua-0.2.7/source/robots/so101/model/robot-soft-gripper-camera.urdf",
}
ARMS = {camera: arm for arm, camera in WRIST.items()}
TTL_SECONDS = 90
MAX_PAIR_SKEW = .050
MAX_FRAME_AGE = .25
MAX_DEPTH_DELTA_MM = 10.
MAX_DEPTH_SPREAD_MM = 8.


def require(condition, message):
    if not condition:
        raise ValueError(message)


def exact(obj, fields):
    require(isinstance(obj, dict) and set(obj) == set(fields), "Unexpected measurement fields")


def xyz_rpy(xyz, angles):
    r, p, y = angles
    cr, cp, cy = map(math.cos, (r, p, y))
    sr, sp, sy = map(math.sin, (r, p, y))
    return rigid([[cy*cp, cy*sp*sr-sy*cr, cy*sp*cr+sy*sr, xyz[0]],
                  [sy*cp, sy*sp*sr+cy*cr, sy*sp*cr-cy*sr, xyz[1]],
                  [-sp, cp*sr, cp*cr, xyz[2]], [0, 0, 0, 1]])


def gripper_from_tcp(arm):
    # The two assemblies have different TCP offsets. Hand-eye uses gripper_link.
    joint = ET.parse(URDF[arm]).find(".//joint[@name='gripper_frame_joint']")
    require(joint.get("type") == "fixed" and joint.find("parent").get("link") == "gripper_link"
            and joint.find("child").get("link") == "gripper_frame_link", "Unexpected TCP frame")
    origin = joint.find("origin")
    return xyz_rpy(*[list(map(float, origin.attrib[k].split())) for k in ("xyz", "rpy")])


def tool_pose(tool):
    x, y, z, w = vector(tool["quaternion"], 4)
    require(abs(math.hypot(x, y, z, w) - 1) < 1e-6, "Invalid RUA quaternion")
    a, b, c = vector(tool["position"], 3)
    return rigid([[1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w), a],
                  [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w), b],
                  [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y), c],
                  [0, 0, 0, 1]])


def optics(report, key, pose):
    c = report["cameras"][key]
    camera = dict(K=[[c["fx"], 0, c["cx"]], [0, c["fy"], c["cy"]], [0, 0, 1]],
                  dist=c["dist"], size=report["image_size"], T_world_from_camera=rigid(pose))
    lens(camera)
    return camera


def check_report(report):
    require(report["verdict"] in ("good", "usable") and report["world"].startswith("hi base_link")
            and report.get("motion_allowed") is not False
            and not any(report.get(k) for k in ("simulation", "demo", "synthetic", "ground_truth"))
            and report.get("mode", "real") in ("real", "hardware", "physical"),
            "Verified physical hi-base calibration required")
    require(report["image_size"] == [640, 480], "Calibration must match the 640 x 480 feeds")
    optics(report, "overview", report["overview_camera"]["matrix"])
    rigid(report["ze_base"]["matrix"])
    for arm in SERIAL:
        optics(report, arm + "_wrist", report[arm + "_wrist_mount"]["matrix"])


def bind(report, cameras, path=ACTIVE):
    check_report(report)
    roles = ("overview", *ARMS)
    ids = {k: cameras["selection"].get(k) for k in roles}
    require(cameras.get("d405_serial") and all(ids.values()) and len(set(ids.values())) == 3
            and all(uid in cameras["devices"] for uid in ids.values()),
            "Check both wrist assignments and the live D405 RGB-D stream in the station")
    data = dict(verified=True, report=report, arms=SERIAL, devices=ids, d405_serial=cameras["d405_serial"])
    content = json.dumps(data, allow_nan=False, indent=2)
    with path.open("x", encoding="utf-8") as f:
        f.write(content + "\n")


def calibrated_pair(binding, wrist, state, ids, sensor):
    arm = ARMS[wrist]
    report = binding["report"]
    check_report(report)
    require(binding.get("verified") is True, "Unverified camera assignments")
    require(binding["d405_serial"] == sensor and bool(sensor)
            and binding["devices"][wrist] == ids[wrist]
            and binding["devices"]["overview"] == ids["overview"]
            and ids[wrist] != ids["overview"] and binding["arms"] == SERIAL,
            "Camera or arm identity changed since calibration")
    mount = rigid(report[arm + "_wrist_mount"]["matrix"])
    base = state["base_pose"]
    rua_from_base = xyz_rpy(base["position_meters"], [0, 0, base["yaw_radians"]])
    hi_from_base = IDENTITY if arm == "hi" else rigid(report["ze_base"]["matrix"])
    # Remove the station's approximate spacing exactly once before applying the measured mount.
    require(math.dist([r[3] for r in rua_from_base[:3]], [r[3] for r in hi_from_base[:3]]) <= .01,
            "Station spacing differs from calibration by more than 10 mm")
    local_tcp = compose(inverse(rua_from_base), tool_pose(state["tool"]))
    local_gripper = compose(local_tcp, inverse(gripper_from_tcp(arm)))
    pose = compose(compose(hi_from_base, local_gripper), mount)
    return (optics(report, "overview", report["overview_camera"]["matrix"]),
            optics(report, arm + "_wrist", pose))


def read_arm(robot, wrist):
    prefix = "/v1/robots/" + str(UUID(robot))
    state = json.loads(request(18994, prefix + "/state"))
    found = [a for a in state["arms"] if a["arm"] == ARMS[wrist]]
    require(len(found) == 1, "Selected wrist arm is not connected")
    a = found[0]
    require(a["mode"] in ("disabled", "holding") and not a.get("active_command") and not a.get("segment")
            and not a.get("fault") and not a.get("active_trip") and a.get("tool")
            and a.get("sampled_unix_nano")
            and 0 <= time.time_ns() - int(a["sampled_unix_nano"]) < 250_000_000,
            "Need recent stationary RUA feedback for the selected wrist")
    return a


def stationary(a, b):
    q0, q1 = [vector(s["measured_joints"], 5) for s in (a, b)]
    require(a["revision"] == b["revision"] and a["mode"] == b["mode"]
            and a["base_pose"] == b["base_pose"]
            and max(abs(x-y) for x, y in zip(q0, q1)) <= .005
            and math.dist(a["tool"]["position"], b["tool"]["position"]) <= .002,
            "Arm changed since capture. Request a new pair")


def depth_at(depth, pixel):
    u, v = (math.floor(x+.5) for x in pixel)
    h, w = depth.raw.shape
    require(1 <= u < w-1 and 1 <= v < h-1 and depth.raw[v, u] > 0
            and math.isfinite(depth.scale) and depth.scale > 0, "No valid D405 depth at that pixel")
    patch = depth.raw[v-1:v+2, u-1:u+2]
    values = patch[patch > 0].astype(float) * (depth.scale * 1000)
    require(len(values) >= 5 and np.isfinite(values).all(), "Insufficient D405 depth support")
    require(float(np.ptp(values)) <= MAX_DEPTH_SPREAD_MM, "Mixed surfaces or noisy D405 depth at pixel")
    return float(np.median(values))


def check_point(pair, depth, marks, checks):
    exact(marks, ("fixed", "wrist"))
    fixed, mobile = pair
    p, q = vector(marks["fixed"], 2), vector(marks["wrist"], 2)
    result = locate(fixed, mobile, p, q)
    xyz = result["xyz_m"]
    rgb_xyz = transform(inverse(fixed["T_world_from_camera"]), xyz)
    predicted = transform(rigid(depth.depth_from_rgb), rgb_xyz)[2]*1000
    measured = depth_at(depth, p)
    delta = abs(predicted-measured)
    checks.append(dict(triangulated_z_mm=round(predicted, 3), d405_z_mm=round(measured, 3),
                       difference_mm=round(delta, 3), limit_mm=MAX_DEPTH_DELTA_MM,
                       ray_gap_mm=result["ray_gap_mm"], angle_deg=result["angle_deg"],
                       reprojection_px=result["reprojection_px"]))
    require(predicted > 0 and delta <= MAX_DEPTH_DELTA_MM + 1e-9,
            "D405 depth disagrees with triangulation. Recheck correspondences and calibration")
    return np.asarray(xyz)


def measure(pair, depth, measurement):
    """With three correspondences, define a right-handed feature frame by Gram-Schmidt."""
    checks = []
    try:
        exact(measurement, ("point", "axes"))
        center = check_point(pair, depth, measurement["point"], checks)
        rotation = None
        if measurement["axes"] is not None:
            axes = measurement["axes"]
            exact(axes, ("x", "xy"))
            a, b = [check_point(pair, depth, axes[k], checks) - center for k in ("x", "xy")]
            require(min(np.linalg.norm(a), np.linalg.norm(b)) >= .01, "Axis landmarks too close")
            x = a/np.linalg.norm(a)
            normal = np.cross(x, b/np.linalg.norm(b))
            require(np.linalg.norm(normal) > .2, "Axis landmarks nearly collinear")
            z = normal/np.linalg.norm(normal)
            rotation = np.column_stack((x, np.cross(z, x), z)).tolist()
        return dict(ok=True, frame="hi_base", xyz_m=center.tolist(),
                    xyz_mm=np.round(center*1000, 3).tolist(), R_hi_from_feature=rotation,
                    depth_checks=checks, kind="feature_pose" if rotation else "point")
    except (KeyError, ArithmeticError, TypeError, ValueError) as exc:
        return dict(ok=False, error=str(exc)[:200], depth_checks=checks)


@dataclass
class Snapshot:
    wrist: str
    state: dict
    binding: dict
    ids: dict
    pair: tuple
    depth: object
    stamp: float
    skew: float


def capture(robot, wrist, binding):
    from dual import pair_video as video
    before = read_arm(robot, wrist)
    start = time.monotonic()
    while True:
        with video.lock:
            overview, mobile = video.frames.get("overview"), video.frames.get(wrist)
            depth = video.rgbd
            ids = {k: video.selection.get(k) for k in ("overview", wrist)}
        now = time.monotonic()
        if overview and mobile and depth and all(ids.values()):
            t0, t1 = overview[0], mobile[0]
            if (start <= min(t0, t1) <= max(t0, t1) <= now and
                    now - min(t0, t1) <= MAX_FRAME_AGE and abs(t0-t1) <= MAX_PAIR_SKEW):
                break
        require(now-start < 1.4, "No fresh D405 RGB-D and wrist pair within 50 ms. Check the SDK and camera assignments")
        time.sleep(.01)
    after = read_arm(robot, wrist)
    stationary(before, after)
    require(int(after["sampled_unix_nano"]) > int(before["sampled_unix_nano"]),
            "No new feedback during capture")
    pair = calibrated_pair(binding, wrist, after, ids, depth.serial)
    for data, camera in zip((overview, mobile), pair):
        with Image.open(io.BytesIO(data[1])) as image:
            require(list(image.size) == camera["size"], "Camera resolution differs from calibration")
    require(list(depth.raw.shape[::-1]) == pair[0]["size"], "Wrong aligned depth dimensions")
    snapshot = Snapshot(wrist, after, binding, ids, pair, depth, min(t0, t1), abs(t0-t1))
    images = {k: base64.b64encode(f[1]).decode() for k, f in (("overview", overview), (wrist, mobile))}
    return snapshot, images


class StereoSession:
    def __init__(self, path=ACTIVE):
        self.path = path
        self.lock = Lock()
        self.frames = {}

    def invoke(self, req):
        try:
            exact(req, ("robot", "run", "wrist", "measurement"))
            robot, run = str(UUID(req["robot"])), str(UUID(req["run"]))
            wrist, value = req["wrist"], req["measurement"]
            require(wrist in ARMS, "Choose left_wrist or right_wrist")
            require(self.path.is_file(), "Missing verified stereo calibration in hardware-local/registered/stereo.json")
            binding = json.loads(self.path.read_bytes())
            key = (robot, run, wrist)
            with self.lock:
                self.frames = {k: v for k, v in self.frames.items()
                               if time.monotonic() - v[1].stamp <= TTL_SECONDS}
                if value is None:
                    snap, images = capture(robot, wrist, binding)
                    self.frames.pop(key, None)
                    if len(self.frames) >= 8:
                        self.frames.pop(next(iter(self.frames)))
                    token = secrets.token_hex(12)
                    self.frames[key] = (token, snap)
                    return dict(ok=True, kind="pixel_request", frame_id=token,
                                images=images, wrist=wrist, fixed="overview", size_px=snap.pair[0]["size"],
                                skew_ms=round(snap.skew*1000, 1), expires_s=TTL_SECONDS)
                exact(value, ("frame_id", "point", "axes"))
                require(key in self.frames and self.frames[key][0] == value["frame_id"],
                        "Stale or unknown pair. Request a fresh capture")
                token, snap = self.frames[key]
                require(binding == snap.binding, "Calibration changed. Recapture")
                from dual import pair_video as video
                with video.lock:
                    require(all(video.selection.get(k) == v for k, v in snap.ids.items())
                            and video.rgbd and video.rgbd.serial == snap.depth.serial
                            and all(video.frame(k) for k in snap.ids),
                            "Camera assignment changed. Recapture")
                stationary(snap.state, read_arm(robot, wrist))
                result = measure(snap.pair, snap.depth, dict(point=value["point"], axes=value["axes"]))
                return dict(result, frame_id=token, wrist=wrist, d405_frame=snap.depth.number,
                            skew_ms=round(snap.skew*1000, 1))
        except (KeyError, IndexError, AttributeError, ValueError, TypeError, RuntimeError,
                ArithmeticError, OSError) as exc:
            return dict(ok=False, error=str(exc)[:200])


session = StereoSession()


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Bind a reviewed physical calibration to the current camera IDs.")
    parser.add_argument("report", type=Path)
    parser.add_argument("--confirm-physical", action="store_true", required=True,
                        help="I verified this physical setup, the measured report and both wrist assignments.")
    args = parser.parse_args()
    try:
        bind(json.loads(args.report.read_bytes()), json.loads(request(18996, "/devices")))
    except FileExistsError:
        parser.error(f"Already bound. Back up and move {ACTIVE} before replacing it.")
    except (KeyError, TypeError, AttributeError, ArithmeticError, ValueError, RuntimeError, OSError) as exc:
        parser.error(str(exc))
    print(f"Bound calibration at {ACTIVE}. No controller changes made.")
