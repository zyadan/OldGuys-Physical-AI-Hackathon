"""Step-by-step board calibration for the two SO-101 arms and the fixed D405.

    ./calibrate.sh          real station (RUA and the camera preview must be running)
    ./calibrate.sh --sim    pretend station, to try the whole flow without hardware

Serves one page on loopback. It only reads cameras and arm state until the operator
presses a button; arm motion goes through RUA (see rua.py).
"""
import argparse
from collections import deque
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import threading
import time
import webbrowser

import cv2
import numpy as np

from . import geometry as g
from . import plan, report, solve

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / "hardware-local"
PORT = 19050
ROLES = {"ran": "right_wrist", "ze": "left_wrist"}
URDF = {"ran": ROOT / "rua/robots/so101/model/robot-soft-gripper-camera.urdf",
        "ze": LOCAL / "registered/stock-camera/robot.urdf"}
SPEED = 20  # degrees per second for automatic views
INTRINSIC_VIEWS = 15


def explain(detail):
    """RUA's reason for not finishing a move, in the operator's words."""
    if "Inter-arm" in detail:
        return "会碰到另一台臂，请把另一台臂收回休息位、离开板子上方"
    if "limited" in detail or "surface" in detail.lower():
        return "离桌面太近，被 RUA 的桌面保护拦下"
    if "outside [" in detail:
        return "超出 RUA 允许的关节范围"
    if "interlock" in detail.lower() or "trip" in detail.lower() or "fault" in detail.lower():
        return "RUA 报保护或故障：" + detail[:120]
    return detail[:120]


class Camera(threading.Thread):
    """Keeps the newest frame of one camera and whether the board is in it."""

    def __init__(self, rig, role):
        super().__init__(daemon=True)
        self.rig, self.role = rig, role
        self.stamp, self.jpeg, self.gray, self.found, self.picture = 0., None, None, None, None
        self.serial, self.scale = 0, None
        self.condition = threading.Condition()

    def run(self):
        last = None
        while True:
            started = time.monotonic()
            jpeg = self.rig.frame(self.role)
            taken = time.monotonic()
            if jpeg and jpeg != last:
                last = jpeg
                colour = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
                if colour is not None:
                    gray = cv2.cvtColor(colour, cv2.COLOR_BGR2GRAY)
                    found, self.scale = g.detect_with_scale(gray, self.scale, None if self.found is None else self.found[1])
                    if found is not None:
                        for x, y in found[1]:
                            cv2.circle(colour, (int(round(x)), int(round(y))), 3, (60, 200, 60), -1, cv2.LINE_AA)
                    picture = cv2.imencode(".jpg", colour, [cv2.IMWRITE_JPEG_QUALITY, 80])[1].tobytes()
                    with self.condition:
                        self.stamp, self.jpeg, self.gray, self.found, self.picture = (
                            taken, jpeg, gray, found, picture)
                        self.serial += 1
                        self.condition.notify_all()
            time.sleep(max(.02, .18 - (time.monotonic() - started)))

    def online(self):
        return time.monotonic() - self.stamp < 2.

    def size(self):
        return None if self.gray is None else (self.gray.shape[1], self.gray.shape[0])

    def fresh(self, count=3, settle=.45, timeout=6.):
        """Board corners averaged over `count` new frames taken after `settle` seconds.

        Returns (ids, px, jitter px, jpeg) or None. Jitter is how far the frame that
        disagrees most sits from the rest, as a typical corner shift.
        """
        time.sleep(settle)
        with self.condition:
            start = self.serial
        # Only frames fetched from now on count: one fetched during the move can be
        # published late, because finding no board in it takes the detector a second.
        frames, begun, deadline = [], time.monotonic(), time.monotonic() + timeout
        while len(frames) < count and time.monotonic() < deadline:
            with self.condition:
                self.condition.wait_for(lambda: self.serial > start, timeout=.5)
                if self.serial == start:
                    continue
                start, gray, jpeg, taken = self.serial, self.gray, self.jpeg, self.stamp
            if taken < begun:
                continue
            frames.append((g.detect_with_scale(gray, self.scale)[0], jpeg))  # full frame: a measurement
        seen = [f for f, _ in frames if f is not None]
        if len(seen) < max(2, count - 1):
            return None
        common = set.intersection(*({tuple(i) for i in ids} for ids, _ in seen))
        ids = np.array(sorted(common))
        if len(ids) < 12:
            return None
        stack = np.array([[dict(zip(map(tuple, i), p))[tuple(k)] for k in ids] for i, p in seen])
        # Real motion shifts every corner of a frame; detector noise moves single corners.
        jitter = float(np.median(np.linalg.norm(stack - np.median(stack, 0), axis=2), axis=1).max())
        return ids, np.median(stack, 0), jitter, frames[-1][1]


class Session:
    def __init__(self, rig, out):
        self.rig, self.out = rig, out
        self.lock = threading.RLock()
        self.cams = {role: Camera(rig, role) for role in ("left_wrist", "overview", "right_wrist")}
        for cam in self.cams.values():
            cam.start()
        self.log = deque(maxlen=120)
        self.busy, self.halt = None, threading.Event()
        self.intrinsics = dict(state="todo", count=0, message="", camera=None)
        self.board = dict(state="todo", message="", reference=None, moved=False, strikes=0)
        self.arms = {name: dict(state="todo", message="", samples=[], blind=0, refused=0, start=None, held=False)
                     for name in ROLES}
        self.result, self.error = None, None
        self.kins = {}
        self._load_saved_intrinsics()
        threading.Thread(target=self._watch_board, daemon=True).start()

    # ---- helpers -------------------------------------------------------------------
    def say(self, text):
        with self.lock:
            self.log.appendleft(f"{datetime.now():%H:%M:%S}　{text}")

    def kin(self, name):
        if name not in self.kins:
            self.kins[name] = getattr(self.rig, "kins", {}).get(name) or g.Arm(URDF[name])
        return self.kins[name]

    def saved_intrinsics(self):
        return LOCAL / "calibration/overview-intrinsics.json"

    def _load_saved_intrinsics(self):
        self.saved = None
        if getattr(self.rig, "sim", False):
            return
        try:
            data = json.loads(self.saved_intrinsics().read_text())
            self.saved = dict(K=np.array(data["K"]), dist=np.array(data["dist"]), rms_px=data["rms_px"],
                              simple=data["simple"], views=data["views"], tilt_spread_deg=data["tilt_spread_deg"],
                              size=tuple(data["size"]), date=data["date"])
        except (OSError, ValueError, KeyError):
            pass

    def start(self, name, target, *args):
        with self.lock:
            if self.busy:
                raise ValueError(f"正在进行：{self.busy}，请先等它结束或按停止")
            self.busy, self.error = name, None
            self.halt.clear()

        def run():
            try:
                target(*args)
            except Exception as exc:  # shown to the operator, never swallowed
                self.error = str(exc) or type(exc).__name__
                self.say("出错：" + self.error)
            finally:
                self.busy = None

        threading.Thread(target=run, daemon=True).start()

    # ---- step 1: fixed camera intrinsics -------------------------------------------
    def collect_intrinsics(self):
        cam, info = self.cams["overview"], self.intrinsics
        info.update(state="running", count=0, message="手持标定板对着 D405，慢慢换角度，每个角度停半秒", camera=None)
        size = cam.size()
        if size is None:
            raise ValueError("D405 没有画面")
        K, views, poses, previous = g.guess_K(size), [], [], None
        deadline = time.monotonic() + 240
        while len(views) < INTRINSIC_VIEWS:
            if self.halt.is_set():
                info.update(state="todo", message="已停止")
                return
            if time.monotonic() > deadline:
                raise ValueError("4 分钟内没有采够，请让板子占画面三分之一以上并多换倾角")
            with cam.condition:
                serial = cam.serial
                cam.condition.wait_for(lambda: cam.serial > serial, timeout=1.)
                gray = cam.gray
            found = None if gray is None else g.detect_with_scale(gray, cam.scale)[0]
            if found is None or len(found[0]) < 40:
                previous = None
                continue
            ids, px = found
            still = False
            if previous is not None:
                before = dict(zip(map(tuple, previous[0]), previous[1]))
                shifts = [np.linalg.norm(p - before[tuple(i)]) for i, p in zip(ids, px) if tuple(i) in before]
                still = len(shifts) > 20 and float(np.median(shifts)) < 1.2
            previous = found
            if not still:
                continue
            T = g.pnp(K, np.zeros(5), ids, px)[0]
            # A view is new if the board is tilted differently or sits somewhere else.
            if all(g.angle_between(T[:3, :3], P[:3, :3]) > math.radians(12)
                   or np.linalg.norm(T[:3, 3] - P[:3, 3]) > .05 for P in poses):
                views.append((ids, px))
                poses.append(T)
                info["count"] = len(views)
                self.say(f"D405 内参：第 {len(views)} 张")
        model = solve.camera_model(views, size)
        model["size"] = size
        info["camera"] = model
        if model["rms_px"] > 1.5:
            info.update(state="todo", message=f"重投影误差 {model['rms_px']:.2f} 像素，太大。请重做，换角度后停稳再动")
            return
        note = "" if model["tilt_spread_deg"] >= 25 else "（倾角变化偏小，建议重做时多倾斜板子）"
        info.update(state="done", message=f"完成：焦距 {model['K'][0, 0]:.0f} 像素，误差 {model['rms_px']:.2f} 像素{note}")
        if not getattr(self.rig, "sim", False):
            path = self.saved_intrinsics()
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(dict(
                K=model["K"].tolist(), dist=model["dist"].tolist(), rms_px=model["rms_px"],
                simple=model["simple"], views=model["views"], tilt_spread_deg=model["tilt_spread_deg"],
                size=list(size), date=f"{datetime.now():%Y-%m-%d %H:%M}"), indent=1))

    def reuse_intrinsics(self):
        size = self.cams["overview"].size()
        if not self.saved or size != self.saved["size"]:
            raise ValueError("没有可沿用的 D405 内参，或画面分辨率变了")
        self.intrinsics.update(state="done", camera=dict(self.saved),
                               message=f"沿用 {self.saved['date']} 的内参，焦距 {self.saved['K'][0, 0]:.0f} 像素")

    # ---- step 2: board on the table ------------------------------------------------
    def confirm_board(self):
        info = self.board
        info.update(state="running", message="正在记录板子位置，请不要碰它")
        seen = self.cams["overview"].fresh(count=5, settle=.8)
        if seen is None or len(seen[0]) < 40:
            info.update(state="todo", message="D405 没有看全标定板。把板平放在两臂之间、D405 能看到的地方")
            return
        ids, px, jitter, _ = seen
        if jitter > 1.:
            info.update(state="todo", message="画面在晃，等板子和相机都静止后再确认")
            return
        had = any(a["samples"] for a in self.arms.values())
        for arm in self.arms.values():
            if arm["state"] != "running":
                arm.update(state="todo", samples=[], message="", blind=0, refused=0)
        self.result = None
        info.update(state="done", reference=(ids, px), moved=False, strikes=0,
                    message="已记录。之后不要再动板子和 D405" + ("；之前采的手臂数据已清空" if had else ""))

    def _watch_board(self):
        """The fixed camera doubles as a guard: if the board shifts, the data is void."""
        cam = self.cams["overview"]
        while True:
            time.sleep(.5)
            info = self.board
            if info["reference"] is None or info["moved"] or cam.found is None or not cam.online():
                continue
            ids, px = cam.found
            ref = dict(zip(map(tuple, info["reference"][0]), info["reference"][1]))
            shifts = [np.linalg.norm(p - ref[tuple(i)]) for i, p in zip(ids, px) if tuple(i) in ref]
            if len(shifts) < 12:
                continue
            info["strikes"] = info["strikes"] + 1 if float(np.median(shifts)) > 3. else 0
            if info["strikes"] >= 4:
                info.update(moved=True, state="todo", message="板子或 D405 被动过了。请重新确认板子位置，手臂数据需要重采")
                self.say("检测到标定板位置变化")

    # ---- step 3 and 4: one arm ------------------------------------------------------
    def look(self, name):
        """Wait until the arm is still, then read joints and the board together."""
        arm, cam = self.rig.arms[name], self.cams[ROLES[name]]
        quiet, last, deadline = time.monotonic(), None, time.monotonic() + 10
        while time.monotonic() < deadline:
            state = arm.state()
            q = np.array(state["joints"])
            if last is None or np.abs(q - last).max() > .002 or state["mode"] == "moving":
                quiet = time.monotonic()
            last = q
            if time.monotonic() - quiet > .4:
                break
            time.sleep(.08)
        else:
            raise ValueError(f"{name} 一直没有停稳")
        seen = cam.fresh()
        after = np.array(arm.state()["joints"])
        q = (last + after) / 2
        if np.abs(after - last).max() > .004:
            return q, None, None, "拍照时手臂还在动"
        if seen is None:
            return q, None, None, "画面里找不到足够的角点"
        if seen[2] > 1.:
            return q, None, None, f"几帧之间角点相差 {seen[2]:.1f} 像素，画面不稳"
        return q, (seen[0], seen[1]), seen[3], ""

    def capture_arm(self, name):
        info, arm = self.arms[name], self.rig.arms.get(name)
        if arm is None:
            raise ValueError(f"RUA 里没有找到 {name}")
        if self.board["state"] != "done":
            raise ValueError("请先完成第 2 步，确认板子位置")
        cam = self.cams[ROLES[name]]
        if not cam.online() or cam.found is None or len(cam.found[0]) < 30:
            raise ValueError(f"{name} 的腕部相机没有看全标定板。先用手把它摆到能看到整块板的位置")
        for other, peer in self.rig.arms.items():
            if other != name and peer.state()["mode"] != "disabled":  # unreadable peer: stop here too
                raise ValueError(f"{other} 还在使能状态。两台臂不能同时伸在板子上方：先扶住 {other} 并卸力，把它放回休息位")
        state = arm.state()
        if state["age_ms"] > 1500:
            raise ValueError(f"{name} 的关节反馈已过期，检查 RUA")
        if state["fault"]:
            raise ValueError(f"{name} 有故障：{state['fault']}。先在 RUA Viewer 里处理")
        info.update(state="running", samples=[], blind=0, refused=0, message="正在使能，手可以松开了", held=True)
        if state["mode"] == "disabled":
            ok, detail = arm.enable()
            if not ok:
                info.update(state="todo", held=False)
                raise ValueError(f"{name} 使能失败：{detail}")
        deadline = time.monotonic() + 6
        while arm.state()["mode"] != "holding":
            if time.monotonic() > deadline:
                raise ValueError(f"{name} 没有进入保持状态，当前 {arm.state()['mode']}")
            time.sleep(.1)
        planner = plan.Planner(self.kin(name), cam.size(), arm.state().get("surface", 0.))
        folder = self.out / name
        folder.mkdir(parents=True, exist_ok=True)
        refused_run, target = 0, None
        while True:
            q, found, jpeg, why = self.look(name)
            status = planner.add(q, found)
            if found is None:
                self.say(f"{name}：这个姿态不算数（{why}），继续下一个")
            if status == "ok":
                info["samples"] = [(s[0], s[1].tolist(), s[2].tolist()) for s in planner.samples]
                if jpeg:
                    (folder / f"{len(planner.samples):02d}.jpg").write_bytes(jpeg)
                if info["start"] is None or len(planner.samples) == 1:
                    info["start"] = [float(v) for v in q]
            else:
                info["blind"] += 1
            info["message"] = f"已采 {len(planner.samples)}/{plan.TARGET} 个视角"
            while True:
                if self.halt.is_set():
                    arm.stop()
                    info.update(state="todo" if len(planner.samples) < plan.MINIMUM else "done",
                                message=f"已停止，保留 {len(planner.samples)} 个视角。手臂还在使能保持，扶住后再卸力")
                    return
                target, reason = planner.next()
                if target is None:
                    break
                ok, detail = arm.move(target, SPEED)
                if ok:
                    refused_run = 0
                    break
                planner.refuse(target)
                info["refused"] += 1
                refused_run += 1
                why = explain(detail)
                self.say(f"{name}：RUA 没有执行一个姿态（{why}），换下一个")
                if refused_run >= 6:
                    target, reason = None, f"RUA 连续拒绝了 6 个姿态：{why}"
                    break
            if target is None:
                break
        self.say(f"{name}：采集结束（{reason}），{len(planner.samples)} 个视角，{info['blind']} 个没看到板")
        if info["start"] is not None:
            arm.move(info["start"], SPEED)  # hand the arm back where the operator left it
        enough = len(planner.samples) >= plan.MINIMUM
        info.update(state="done" if enough else "todo",
                    message=(f"完成，{len(planner.samples)} 个视角。手臂回到了你摆的姿态并保持着" if enough else
                             f"只采到 {len(planner.samples)} 个视角（{reason}）。处理后换一个离板 20 厘米左右、板在画面中央的姿态重来"))

    def release_arm(self, name):
        """Cut the motors where the arm is. The operator has said they are holding it.

        RUA's ordinary disable first returns to the pose the arm had when it was enabled,
        which here is the hand-placed pose over the board, so there is no rest pose to
        drive to: the arm goes limp in place either way.
        """
        arm = self.rig.arms[name]
        ok, detail = arm.release(False)
        if not ok:
            ok, detail = arm.release(True)
        if not ok:
            raise ValueError(f"{name} 没有卸力：{explain(detail)}")
        self.arms[name]["held"] = False
        self.say(f"{name} 已卸力")

    # ---- step 5 --------------------------------------------------------------------
    def solve(self):
        if self.board["moved"] or self.board["state"] != "done":
            raise ValueError("板子位置没有确认或被动过")
        if self.intrinsics["state"] != "done":
            raise ValueError("D405 内参还没做")
        for name, info in self.arms.items():
            if len(info["samples"]) < plan.MINIMUM:
                raise ValueError(f"{name} 的视角不够")
        size = {name: self.cams[role].size() for name, role in ROLES.items()}
        samples = {name: [(q, np.array(ids), np.array(px)) for q, ids, px in info["samples"]]
                   for name, info in self.arms.items()}
        kins = {name: self.kin(name) for name in ROLES}
        result = solve.solve(kins, samples, size, self.intrinsics["camera"], self.board["reference"])
        result["created"] = f"{datetime.now():%Y-%m-%d %H:%M:%S}"
        truth = getattr(self.rig, "truth", None)
        if truth:
            t = truth()
            got, want = np.array(result["ze_base"]["matrix"]), t["T_ran_ze"]
            cam, cam_true = np.array(result["overview_camera"]["matrix"]), t["T_ran_overview"]
            result["simulation_check"] = dict(
                ze_base_error_mm=round(1000 * float(np.linalg.norm(got[:3, 3] - want[:3, 3])), 2),
                ze_base_error_deg=round(math.degrees(g.angle_between(got[:3, :3], want[:3, :3])), 2),
                overview_error_mm=round(1000 * float(np.linalg.norm(cam[:3, 3] - cam_true[:3, 3])), 2))
        self.out.mkdir(parents=True, exist_ok=True)
        (self.out / "result.json").write_text(json.dumps(result, indent=1, ensure_ascii=False))
        (self.out / "result.svg").write_text(report.svg(result))
        (self.out / "views.json").write_text(json.dumps(
            dict(arms={n: i["samples"] for n, i in self.arms.items()},
                 board=[v.tolist() for v in self.board["reference"]]), ensure_ascii=False))
        result["files"] = str(self.out)
        self.result = result
        self.say("求解完成：" + dict(good="结果可靠", usable="结果可用，有提示", redo="建议重做")[result["verdict"]])

    # ---- what the page shows ---------------------------------------------------------
    def snapshot(self):
        cams = {}
        for role, cam in self.cams.items():
            cams[role] = dict(online=cam.online(), corners=0 if cam.found is None or not cam.online() else len(cam.found[0]))
        arms = {}
        for name, info in self.arms.items():
            arm, live, offline = self.rig.arms.get(name), None, "RUA 里没有找到这台臂：先启动 RUA station"
            if arm is not None:
                try:
                    s = arm.state()
                    live = dict(mode=s["mode"], fault=s["fault"], fresh=s["age_ms"] < 1500,
                                joints=[round(math.degrees(v), 1) for v in s["joints"]])
                except Exception as exc:
                    offline = str(exc) or type(exc).__name__
            arms[name] = dict(state=info["state"], message=info["message"], views=len(info["samples"]),
                              blind=info["blind"], refused=info["refused"], live=live,
                              offline=None if live else offline)
        return dict(
            sim=bool(getattr(self.rig, "sim", False)), busy=self.busy, error=self.error, log=list(self.log)[:14],
            cams=cams, arms=arms, target=plan.TARGET, minimum=plan.MINIMUM,
            intrinsics=dict(state=self.intrinsics["state"], message=self.intrinsics["message"],
                            count=self.intrinsics["count"], need=INTRINSIC_VIEWS,
                            saved=None if not self.saved else self.saved["date"]),
            board=dict(state=self.board["state"], message=self.board["message"], moved=self.board["moved"]),
            notes=list(getattr(self.rig, "notes", [])),
            result=self.result)

    def act(self, action, arm=None):
        if action == "stop":
            self.halt.set()
            for name, info in self.arms.items():
                if info["state"] == "running" and name in self.rig.arms:
                    self.rig.arms[name].stop()
            self.say("已按停止")
            return
        if arm is not None and arm not in ROLES:
            raise ValueError("未知机械臂")
        if action == "intrinsics":
            if hasattr(self.rig, "handheld"):
                self.rig.handheld = True

            def run():
                try:
                    self.collect_intrinsics()
                finally:
                    if hasattr(self.rig, "handheld"):
                        self.rig.handheld = False
            self.start("D405 内参采集", run)
        elif action == "reuse":
            self.reuse_intrinsics()
        elif action == "board":
            self.start("记录板子位置", self.confirm_board)
        elif action == "arm":
            self.start(f"{arm} 自动采集", self.capture_arm, arm)
        elif action == "release":
            self.start(f"{arm} 卸力", self.release_arm, arm)
        elif action == "solve":
            self.start("求解", self.solve)
        elif action == "rescan":
            if hasattr(self.rig, "refresh"):
                self.rig.refresh()
        else:
            raise ValueError("未知操作")


class Handler(BaseHTTPRequestHandler):
    session = None

    def log_message(self, *args):
        pass

    def send(self, status, body, mime):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Frame-Options", "DENY")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.headers.get("Host") != f"127.0.0.1:{PORT}":
            return self.send_error(403)
        path = self.path.split("?")[0]
        if path == "/":
            return self.send(200, (Path(__file__).parent / "index.html").read_bytes(), "text/html; charset=utf-8")
        if path == "/api/state":
            return self.send(200, json.dumps(self.session.snapshot(), ensure_ascii=False).encode(), "application/json")
        if path.startswith("/frame/") and path[7:] in self.session.cams:
            cam = self.session.cams[path[7:]]
            if not cam.online() or cam.picture is None:
                return self.send_error(503)
            return self.send(200, cam.picture, "image/jpeg")
        if path == "/result.svg" and self.session.result:
            return self.send(200, report.svg(self.session.result).encode(), "image/svg+xml")
        self.send_error(404)

    def do_POST(self):
        if (self.headers.get("Host") != f"127.0.0.1:{PORT}"
                or self.headers.get("Origin") != f"http://127.0.0.1:{PORT}"
                or self.headers.get("Content-Type") != "application/json" or self.path != "/api/do"):
            return self.send_error(403)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size < 400:
                raise ValueError("请求无效")
            request = json.loads(self.rfile.read(size))
            self.session.act(request.get("action"), request.get("arm"))
            body = dict(ok=True)
        except Exception as exc:
            body = dict(ok=False, detail=str(exc) or type(exc).__name__)
        self.send(200, json.dumps(body, ensure_ascii=False).encode(), "application/json")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sim", action="store_true", help="不接硬件，用仿真的两臂和三台相机走一遍流程")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    stamp = f"{datetime.now():%Y%m%d-%H%M%S}"
    if args.sim:
        from . import sim
        rig = sim.SimStation()
        out = LOCAL / "calibration" / f"sim-{stamp}"
    else:
        from . import rua
        rig = rua.Station()
        out = LOCAL / "calibration" / stamp
    Handler.session = Session(rig, out)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://127.0.0.1:{PORT}/"
    print("标定向导：", url, "（仿真）" if args.sim else "", flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    server.serve_forever()


if __name__ == "__main__":
    main()
