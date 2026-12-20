"""RUA access for the calibration app.

State is read straight from the HTTP API. Anything that powers or moves an arm goes
through the `rua` CLI on its own named connection, so RUA keeps doing the preflight,
limit, table and collision checks, and the Viewer's own connection is left alone.
"""
import json
import math
import os
from pathlib import Path
import subprocess
import time
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / "hardware-local"
CLI = LOCAL / "rua-0.2.7/venv/bin/rua"
CONNECTION = "board-calibration"
# The combined station first, then the standalone ran controller.
APIS = {"http://127.0.0.1:18994": LOCAL / "rua-0.2.7/ze/workspaces.sqlite3",
        "http://127.0.0.1:8792": LOCAL / "ran-step3/runtime/workspace.sqlite3"}
PREVIEW = "http://127.0.0.1:18996"
ROLES = {"ran": "right_wrist", "ze": "left_wrist", "overview": "overview"}
_open = build_opener(ProxyHandler({})).open


def fetch(url, timeout=2., data=None, headers=None):
    request = Request(url, data=data, headers=headers or {})
    with _open(request, timeout=timeout) as response:
        return response.read(8_000_000)


class RuaArm:
    def __init__(self, api, robot, arm, database=None):
        self.api, self.robot, self.arm, self.database = api, robot, arm, database
        self.prefix = f"{api}/v1/robots/{quote(robot, safe='')}"

    def state(self):
        try:
            data = json.loads(fetch(self.prefix + "/state"))
        except HTTPError as exc:
            detail = exc.read(300).decode("utf-8", "replace")
            if "not set up" in detail:
                raise RuntimeError("RUA 已启动，但手臂还没上线：先在 RUA Viewer 里连接手臂") from None
            raise RuntimeError(f"RUA 返回 {exc.code}：{detail[:120]}") from None
        except (OSError, ValueError):
            raise RuntimeError("连不上 RUA") from None
        found = [a for a in data["arms"] if a["arm"] == self.arm]
        if len(found) != 1:
            raise RuntimeError("RUA 里没有这台机械臂")
        a = found[0]
        problem = a.get("fault") or a.get("active_trip") or a.get("recovery_issue")
        if problem and not isinstance(problem, str):
            problem = json.dumps(problem, ensure_ascii=False)[:200]
        surface = (data.get("surface_guard") or {}).get("surface_height_meters") or 0.
        base = a.get("base_pose") or {}
        return dict(mode=a["mode"], joints=[float(v) for v in a["measured_joints"]],
                    age_ms=(time.time_ns() - int(a["sampled_unix_nano"])) / 1e6, fault=problem or None,
                    revision=a.get("revision", 0), surface=float(surface) - float((base.get("position_meters") or [0, 0, 0])[2]),
                    tool=(a.get("tool") or {}).get("position"), base_pose=base,
                    interlocks=a.get("interlocks") or [])

    def _cli(self, *args, stdin=None, timeout=90):
        env = {k: v for k, v in os.environ.items() if k in ("HOME", "PATH", "TMPDIR", "LANG", "USER")}
        env.update(RUA_API_URL=self.api, HF_LEROBOT_CALIBRATION=str(LOCAL / "registered"))
        if self.database:
            env["RUA_WORKSPACE_DATABASE"] = str(self.database)
        command = [str(CLI), *args, "--robot", self.robot, "--connection", CONNECTION]
        try:
            done = subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=timeout, env=env)
        except subprocess.TimeoutExpired:
            return False, "RUA 命令超时"
        except OSError as exc:
            return False, f"无法运行 rua 命令：{exc}"
        if done.returncode == 0:
            return True, done.stdout.strip()[-400:]
        detail = done.stderr.strip() or done.stdout.strip()
        try:
            error = json.loads(detail.splitlines()[-1])["error"]
            detail = f"{error.get('kind', '')}: {error.get('detail', '')}"
        except (ValueError, KeyError, IndexError, TypeError):
            pass
        return False, detail[-400:]

    def enable(self):
        ok, detail = self._cli("connect", "--no-record")
        if not ok:
            return ok, detail
        revision = self.state()["revision"]
        return self._cli("enable", self.arm, "--expected-revision", f"{self.arm}={revision}")

    def move(self, q, speed_deg=20):
        action = dict(goal=dict(joints_degrees=[round(math.degrees(v), 3) for v in q]),
                      max_joint_speed_degrees_per_second=speed_deg)
        job = dict(steps=[dict(arms={self.arm: action})])
        return self._cli("job", "run", "-", "--purpose", "Board calibration view", stdin=json.dumps(job))

    def stop(self):
        return self._cli("stop", self.arm, timeout=15)

    def release(self, immediately=False):
        result = self._cli("disable", self.arm, *(["--immediately"] if immediately else []))
        if result[0]:
            self._cli("disconnect", timeout=15)
        return result


def discover(apis=None):
    """Find ran and ze on whichever local RUA servers are up. Returns ({name: RuaArm}, notes)."""
    found, notes = {}, []
    for api, database in (apis or APIS).items():
        try:
            robots = json.loads(fetch(api + "/v1/robots", timeout=1.5))
        except (OSError, ValueError):
            continue
        for robot in robots:
            for arm in robot.get("arms", []):
                name = arm.get("name")
                key = "ran" if name == "arm" and api.endswith(":8792") else name
                if key in ("ran", "ze") and key not in found:
                    found[key] = RuaArm(api, robot["id"], name, database if Path(database).exists() else None)
    for name in ("ran", "ze"):
        if name not in found:
            notes.append(f"RUA 里没有找到 {name}")
    return found, notes


class Station:
    """The real rig: arms from RUA, frames from the camera preview service."""
    sim = False

    def __init__(self):
        self.arms, self.notes = discover()

    def refresh(self):
        self.arms, self.notes = discover()

    def frame(self, role):
        try:
            return fetch(f"{PREVIEW}/preview/{role}", timeout=1.5)
        except (OSError, ValueError):
            return None

    def cameras(self):
        try:
            return json.loads(fetch(PREVIEW + "/devices", timeout=1.5))
        except (OSError, ValueError):
            return None

    def assign(self, role, index):
        body = json.dumps(dict(role=role, index=index)).encode()
        fetch(PREVIEW + "/video", timeout=9, data=body,
              headers={"Content-Type": "application/json", "Origin": PREVIEW})
