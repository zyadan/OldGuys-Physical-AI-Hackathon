"""Choose the next wrist view online. Nothing here is a stored pose.

Every proposal starts from the pose the operator placed by hand. After each capture the
camera mount and board pose are re-estimated from all views so far, and the next view is
the candidate that adds the most new viewing direction while the whole board is still
predicted inside the image, joints stay inside the URDF range and the wrist stays clear
of the table. How far a view may stray from the hand-placed pose grows only while the
predictions keep coming true, and shrinks again when a view loses the board.
"""
import itertools
import math

import numpy as np

from . import geometry as g

TARGET = 24  # views wanted per arm, about three minutes
MINIMUM = 8  # fewer than this is not solved
JOINT_MARGIN = math.radians(5)
SMALL = math.radians(1) * np.array([8, 5, 5, 8, 12])  # first moves, safe with a poor mount guess
LARGE = math.radians(1) * np.array([24, 14, 14, 24, 45])  # widest offset from the placed pose
CLEARANCE = .045  # metres between table and wrist, camera or jaw
CLEAR_LINKS = ("gripper_link", g.TOOL, "wrist_link", "moving_jaw_so101_v1_link")
# Roll, wrist pitch and pan first: three different rotation axes from tiny moves.
FIRST = ((4, 1), (3, -1), (0, 1), (3, 1), (0, -1), (4, -1), (1, 1), (2, 1), (1, -1), (2, -1))
MAX_BLIND = 4  # consecutive views without the board before giving up
EXTRA_TRIES = 12


def estimate(arm, samples, size, surface=0.):
    """Planning-quality camera model from the views so far."""
    views = [(ids, px) for _, ids, px in samples]
    K, dist = g.guess_K(size), np.zeros(5)
    try:
        # Even one tilted view fixes the focal length roughly, which fixes the range.
        _, K2, _, _ = g.calibrate_camera(views, size, simple=True)
        if g.intrinsics_ok(K2, size):
            K = K2
    except Exception:
        pass
    nominal = arm.nominal_camera()
    solution = g.solve_arm([(arm.fk(q), ids, px) for q, ids, px in samples], K, dist, nominal,
                           prior=g.planning_prior(nominal, surface))
    return K, dist, solution["X"], solution["B"]


def predict(K, T_cam_board):
    points = g.board_points(g.ALL_IDS) @ T_cam_board[:3, :3].T + T_cam_board[:3, 3]
    if points[:, 2].min() < .05:
        return None
    return points[:, :2] / points[:, 2:] * K[0, 0] + K[:2, 2]


def visible(K, size, T_cam_board, margin):
    """Fraction of the 64 corners predicted inside the image, range and viewing angle."""
    px = predict(K, T_cam_board)
    if px is None:
        return 0., math.inf, math.pi
    w, h = size
    inside = ((px[:, 0] > margin * w) & (px[:, 0] < (1 - margin) * w)
              & (px[:, 1] > margin * h) & (px[:, 1] < (1 - margin) * h))
    distance = float(np.linalg.norm(T_cam_board[:3, 3]))
    # Angle between the board normal and the line of sight.
    incidence = math.acos(max(-1., min(1., float(-T_cam_board[:3, 2] @ T_cam_board[:3, 3]) / distance)))
    return float(inside.mean()), distance, incidence


class Planner:
    def __init__(self, arm, size, surface=0.):
        self.arm, self.size, self.surface = arm, size, surface
        self.samples, self.tried = [], []
        self.trust, self.blind_run, self.expected = .3, 0, None
        self.model = None

    def add(self, q, found):
        """Record what the camera saw at joints q. Returns a short status word."""
        q = [float(v) for v in q]
        self.tried.append(q)
        if found is None:
            self.blind_run += 1
            self.trust = max(self.trust / 2, .15)
            return "blind"
        ids, px = found
        if self.expected is not None:
            K, T = self.expected
            guess = predict(K, T)
            error = math.inf if guess is None else float(np.median(np.linalg.norm(
                guess[ids[:, 0] * g.N + ids[:, 1]] - px, axis=1)))
            if error < .1 * self.size[0]:
                self.trust = min(1., self.trust * 1.5)
            elif error > .2 * self.size[0]:
                self.trust = max(self.trust * .6, .15)
        self.samples.append((q, ids, px))
        self.blind_run, self.model = 0, None
        return "ok"

    def refuse(self, q):
        """RUA would not go there. Never propose it again."""
        self.tried.append([float(v) for v in q])
        self.expected = None

    def _candidates(self, q0):
        if len(self.samples) < 4:
            for k, sign in FIRST:
                d = np.zeros(5)
                d[k] = sign * SMALL[k]
                yield q0 + d, True
        steps = [np.linspace(-1, 1, 5) * LARGE[k] * self.trust for k in range(5)]
        for combo in itertools.product(*steps):
            yield q0 + np.array(combo), False

    def next(self):
        """Return (joints, reason) for the next pose, or (None, reason) when finished."""
        if len(self.samples) >= TARGET:
            return None, "已采够"
        if not self.samples:
            return None, "第一眼没有看到标定板"
        if self.blind_run >= MAX_BLIND:
            return None, f"连续 {MAX_BLIND} 个姿态看不到板"
        if len(self.tried) >= TARGET + EXTRA_TRIES:
            return None, "尝试次数已到上限"
        if self.model is None:
            self.model = estimate(self.arm, self.samples, self.size, self.surface)
        K, dist, X, B = self.model
        arm = self.arm
        q0 = np.asarray(self.samples[0][0], float)
        # URDF range with a margin, widened just enough to contain the hand-placed pose:
        # a view may never push a joint further out than the operator already had it.
        limits = np.array(arm.limits())
        low = np.minimum(limits[:, 0] + JOINT_MARGIN, q0)
        high = np.maximum(limits[:, 1] - JOINT_MARGIN, q0)
        seen = [g.inv(arm.fk(q) @ X) @ B for q, _, _ in self.samples]
        best = None
        for q, first in self._candidates(q0):
            if ((q < low - 1e-9) | (q > high + 1e-9)).any():
                continue
            if any(np.abs(q - np.asarray(t)).max() < math.radians(3) for t in self.tried):
                continue
            T_base_cam = arm.fk(q) @ X
            T_cam_board = g.inv(T_base_cam) @ B
            fraction, distance, incidence = visible(K, self.size, T_cam_board, .12 if first else .07)
            if fraction < (.9 if first else .97) or not .11 < distance < .40 or incidence > math.radians(52):
                continue
            heights = [arm.fk(q, link)[2, 3] for link in CLEAR_LINKS] + [T_base_cam[2, 3]]
            if min(heights) < self.surface + CLEARANCE:
                continue
            if first:
                best = (0, q, T_cam_board)
                break  # first safe small move in the listed order
            # New information: how far this viewing direction is from every view so far.
            novelty = min(g.angle_between(T[:3, :3], T_cam_board[:3, :3])
                          + 3 * np.linalg.norm(g.inv(T)[:3, 3] - g.inv(T_cam_board)[:3, 3]) for T in seen)
            if best is None or novelty > best[0]:
                best = (novelty, q, T_cam_board)
        if best is None:
            return None, "没有更多既安全又能看到整块板的姿态"
        self.expected = (K, best[2])
        return [float(v) for v in best[1]], "ok"
