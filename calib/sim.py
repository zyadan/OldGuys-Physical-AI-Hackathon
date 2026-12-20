"""A pretend station for trying the calibration without hardware.

Two SO-101 models with known base poses, three pinhole cameras with known intrinsics and
a rendered copy of the 9 x 9 marker checkerboard. The truth is kept so the result can be
scored. Nothing in here talks to RUA or a serial port.
"""
import math
import threading
import time

import cv2
import numpy as np

from . import geometry as g

SIZE = (640, 480)
PX = 48  # texture pixels per square
QUIET = 1.5  # blank border around the squares, in squares


def texture():
    n = int((9 + 2 * QUIET) * PX)
    image = np.full((n, n), 235, np.uint8)
    o = int(QUIET * PX)
    for r in range(9):
        for c in range(9):
            if (r + c) % 2 == 0:
                image[o + r * PX:o + (r + 1) * PX, o + c * PX:o + (c + 1) * PX] = 20
    # Canonical layout of the three dots, see geometry._index.
    for (r, c), colour in (((3, 4), 20), ((4, 4), 235), ((3, 3), 235)):
        cv2.circle(image, (o + c * PX + PX // 2, o + r * PX + PX // 2), int(.2 * PX), colour, -1, cv2.LINE_AA)
    return cv2.GaussianBlur(image, (0, 0), 1.2)


TEXTURE = texture()


def render(K, dist, T_cam_board, rng, occlude=False):
    """Ray-cast the board plane so lens distortion is exact."""
    w, h = SIZE
    u, v = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    rays = cv2.undistortPoints(np.stack((u, v), -1).reshape(-1, 1, 2), K, dist).reshape(-1, 2)
    T = g.inv(T_cam_board)
    d = np.column_stack((rays, np.ones(len(rays)))) @ T[:3, :3].T
    with np.errstate(divide="ignore", invalid="ignore"):
        s = -T[2, 3] / d[:, 2]
    hit = T[:3, 3] + s[:, None] * d
    centre = (4.5 + QUIET) * PX
    mx = (hit[:, 0] / g.SQUARE * PX + centre - .5).astype(np.float32)
    my = (-hit[:, 1] / g.SQUARE * PX + centre - .5).astype(np.float32)
    bad = ~(s > 0)
    mx[bad] = my[bad] = -10
    image = cv2.remap(TEXTURE, mx.reshape(h, w), my.reshape(h, w), cv2.INTER_LINEAR,
                      borderMode=cv2.BORDER_CONSTANT, borderValue=190)
    if occlude:  # the fixed jaw, always in the lower part of a wrist image
        cv2.fillConvexPoly(image, np.array([[230, 480], [270, 380], [330, 370], [400, 480]]), 225)
    image = cv2.GaussianBlur(image, (0, 0), .7).astype(np.float32) + rng.normal(0, 2.5, image.shape)
    return np.clip(image, 0, 255).astype(np.uint8)


def pose(xyz, yaw=0., tilt=(0., 0.)):
    return g.transform(g.rpy(tilt[0], tilt[1], yaw), xyz)


def look_at(eye, target, up=(0, 0, 1)):
    z = np.asarray(target, float) - eye
    z /= np.linalg.norm(z)
    x = np.cross(z, up)
    x /= np.linalg.norm(x)
    return g.transform(np.column_stack((x, np.cross(z, x), z)), eye)


class SimArm:
    def __init__(self, world, name, urdf, T_world_base, X, K, dist, q):
        self.world, self.name, self.kin = world, name, g.Arm(urdf)
        self.T_world_base, self.X, self.K, self.dist = T_world_base, X, K, dist
        self.q = np.array(q, float)
        self.q_true = self.q.copy()
        self.mode, self.fault, self.revision = "disabled", None, 0
        self.surface = 0.

    def state(self):
        return dict(mode=self.mode, joints=[float(v) for v in self.q], age_ms=5, fault=self.fault,
                    revision=self.revision, tool=self.kin.fk(self.q, g.TOOL)[:3, 3].tolist(),
                    surface=self.surface)

    def enable(self):
        self.mode = "holding"
        return True, ""

    def move(self, q, speed_deg=20):
        if self.mode != "holding":
            return False, "机械臂未使能"
        q = np.asarray(q, float)
        limits = np.array(self.kin.limits())
        if ((q < limits[:, 0]) | (q > limits[:, 1])).any():
            return False, "目标超出关节范围"
        self.mode = "moving"
        start, t = self.q.copy(), max(.15, np.abs(q - self.q).max() / math.radians(speed_deg) * self.world.speedup)
        steps = max(2, int(t / .03))
        for k in range(1, steps + 1):
            if self.world.stopping:
                self.mode = "holding"
                return False, "已停止"
            self.q = start + (q - start) * k / steps
            self.q_true = self.q
            time.sleep(t / steps)
        # Backlash and encoder error: the true pose differs slightly from what is reported.
        self.q_true = q + self.world.rng.normal(0, math.radians(self.world.joint_noise_deg), 5)
        self.q = q + self.world.rng.normal(0, math.radians(.02), 5)
        self.mode = "holding"
        return True, ""

    def stop(self):
        self.world.stopping = True
        time.sleep(.1)
        self.world.stopping = False
        return True, ""

    def release(self, immediately=False):
        self.mode = "disabled"
        return True, ""

    def camera_pose(self):
        return self.T_world_base @ self.kin.fk(self.q_true) @ self.X


class SimWorld:
    """Truth for the pretend station, world frame = ran base."""
    roles = {"right_wrist": "ran", "left_wrist": "ze"}

    def __init__(self, urdfs, seed=3, joint_noise_deg=.15, speedup=.25):
        self.rng = np.random.default_rng(seed)
        self.joint_noise_deg, self.speedup, self.stopping = joint_noise_deg, speedup, False
        self.lock = threading.Lock()
        self.T_ran_ze = pose([.011, .172, .0015], math.radians(2.6), (math.radians(.3), math.radians(-.2)))
        self.T_ran_board = pose([.225, .09, .003], math.radians(25))
        eye = np.array([-.06, .085, .27])
        self.T_ran_d405 = look_at(eye, [.24, .09, 0.])
        self.K = dict(ran=np.array([[505., 0, 326], [0, 505., 233], [0, 0, 1]]),
                      ze=np.array([[532., 0, 311], [0, 532., 246], [0, 0, 1]]),
                      overview=np.array([[392., 0, 323], [0, 392., 238], [0, 0, 1]]))
        self.dist = dict(ran=np.array([-.06, .03, 0, 0, 0]), ze=np.array([.04, -.02, 0, 0, 0]),
                         overview=np.zeros(5))
        self.handheld = False
        self._hand = (0., None)
        self.arms = {}
        for name, base, mount in (("ran", np.eye(4), ((.004, -.003, .005), (.03, -.04, .02))),
                                  ("ze", self.T_ran_ze, ((.006, -.02, .012), (-.38, .05, .03)))):
            kin = g.Arm(urdfs[name])
            X = kin.nominal_camera() @ g.transform(g.rot(mount[1]), mount[0])
            # A pose a person might leave the arm in: looking down at the board.
            q = self._aim(kin, base, X)
            self.arms[name] = SimArm(self, name, urdfs[name], base, X, self.K[name], self.dist[name], q)

    def _aim(self, kin, base, X):
        """Search a pose that puts the board near the image centre from about 22 cm."""
        target = (g.inv(base) @ self.T_ran_board)[:3, 3]
        best = None
        for _ in range(6000):
            q = self.rng.uniform([-1.2, -1.2, -.6, .2, -1.6], [1.2, .6, 1.4, 1.6, 1.6])
            T = kin.fk(q) @ X
            rel = g.inv(T) @ np.append(target, 1)
            if rel[2] < .16 or rel[2] > .26 or min(kin.fk(q, g.TOOL)[2, 3], kin.fk(q)[2, 3]) < .07:
                continue
            score = abs(rel[0]) + abs(rel[1]) + .3 * abs(rel[2] - .21) + .05 * (1 + T[2, 2])
            if best is None or score < best[0]:
                best = (score, q)
        return best[1]

    def frame(self, role):
        if role == "overview":
            if self.handheld:
                T = self._handheld_pose()
            else:
                T = g.inv(self.T_ran_d405) @ self.T_ran_board
            image = render(self.K["overview"], self.dist["overview"], T, self.rng)
        else:
            arm = self.arms[self.roles[role]]
            image = render(arm.K, arm.dist, g.inv(arm.camera_pose()) @ self.T_ran_board, self.rng, occlude=True)
        return cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 90])[1].tobytes()

    def _handheld_pose(self):
        """Someone holding the board in front of the D405: a new pose every 1.5 s."""
        now = time.monotonic()
        with self.lock:
            if self._hand[1] is None or now - self._hand[0] > 1.5:
                r = self.rng
                T = g.transform(g.rot(r.uniform(-.55, .55, 3) * [1, 1, 1.5]),
                                [r.uniform(-.07, .07), r.uniform(-.05, .05), r.uniform(.2, .34)])
                self._hand = (now, T @ g.transform(g.rpy(math.pi, 0, 0)))
            return self._hand[1]

    def truth(self):
        return dict(T_ran_ze=self.T_ran_ze, T_ran_board=self.T_ran_board, T_ran_overview=self.T_ran_d405,
                    X={name: arm.X for name, arm in self.arms.items()}, K=self.K, dist=self.dist)


class SimStation(SimWorld):
    """The pretend rig behind `./calibrate.sh --sim`."""
    sim = True
    notes = ()

    def __init__(self, urdf=None, **options):
        from pathlib import Path
        urdf = urdf or Path(__file__).resolve().parents[1] / "rua/robots/so101/model/robot-soft-gripper-camera.urdf"
        super().__init__(dict(ran=urdf, ze=urdf), **options)
        self.kins = {name: arm.kin for name, arm in self.arms.items()}
