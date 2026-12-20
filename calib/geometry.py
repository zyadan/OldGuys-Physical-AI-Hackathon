"""Board calibration maths: URDF kinematics, marker checkerboard detection and solving.

Frames are 4x4 matrices named T_a_b, mapping points in b into a. SI units.
Arm base frame: +X forward, +Y left, +Z up (RUA convention).
Camera frame: +X right, +Y down, +Z forward (OpenCV convention).
Board frame: origin at the centre of the centre square (the one with a white dot),
+Z out of the printed face.
"""
import math
import xml.etree.ElementTree as ET

import cv2
import numpy as np

SQUARE = 0.012  # metres per square, 9 x 9 squares
N = 8  # inner corners per side
JOINTS = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll")
CAMERA_PARENT = "gripper_link"
TOOL = "gripper_frame_link"
# Nominal wrist camera in gripper_link, checked against a real ze frame (see test).
# The URDF only places the camera board, it carries no optical convention.
CAMERA_JOINT = "wrist_camera_board_joint"


def transform(R=None, t=None):
    T = np.eye(4)
    if R is not None:
        T[:3, :3] = R
    if t is not None:
        T[:3, 3] = np.ravel(t)
    return T


def inv(T):
    R = T[:3, :3]
    return transform(R.T, -R.T @ T[:3, 3])


def rot(rvec):
    return cv2.Rodrigues(np.asarray(rvec, float).reshape(3, 1))[0]


def rvec(R):
    return cv2.Rodrigues(np.asarray(R, float))[0].ravel()


def rpy(r, p, y):
    cr, sr, cp, sp, cy, sy = math.cos(r), math.sin(r), math.cos(p), math.sin(p), math.cos(y), math.sin(y)
    return np.array([[cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
                     [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
                     [-sp, cp * sr, cp * cr]])


def perturb(T, d):
    """Right-multiply a small motion: rotation vector d[:3], translation d[3:]."""
    return T @ transform(rot(d[:3]), d[3:])


def angle_between(Ra, Rb):
    return float(np.linalg.norm(rvec(Ra.T @ Rb)))


def yaw_of(T):
    return math.atan2(T[1, 0], T[0, 0])


class Arm:
    """Forward kinematics straight from a URDF. Joint angles are RUA's measured_joints."""

    def __init__(self, urdf):
        self.parents, self._limits = {}, {}
        for joint in ET.parse(urdf).getroot().findall("joint"):
            limit = joint.find("limit")
            if limit is not None and joint.get("name") in JOINTS:
                self._limits[joint.get("name")] = (float(limit.get("lower")), float(limit.get("upper")))
            origin = joint.find("origin")
            xyz = [float(v) for v in (origin.get("xyz", "0 0 0") if origin is not None else "0 0 0").split()]
            angles = [float(v) for v in (origin.get("rpy", "0 0 0") if origin is not None else "0 0 0").split()]
            axis = joint.find("axis")
            self.parents[joint.find("child").get("link")] = (
                joint.find("parent").get("link"), joint.get("name"), joint.get("type"),
                transform(rpy(*angles), xyz),
                np.array([float(v) for v in axis.get("xyz").split()]) if axis is not None else None)

    def fk(self, q, link=CAMERA_PARENT):
        if len(q) != len(JOINTS):
            raise ValueError("需要 5 个关节角")
        angles = dict(zip(JOINTS, q))
        T = np.eye(4)
        while link in self.parents:
            parent, name, kind, origin, axis = self.parents[link]
            step = origin
            if kind == "revolute" and name in angles:
                step = origin @ transform(rot(axis * angles[name]))
            T = step @ T
            link = parent
        return T

    def nominal_camera(self):
        """T_gripper_camera guess: lens along the camera board's +Z, image up along its +Y.

        Only a starting point. A real ze frame put its camera about 22 degrees away.
        """
        for parent, name, _, origin, _ in self.parents.values():
            if name == CAMERA_JOINT and parent == CAMERA_PARENT:
                return origin @ transform(rpy(0, 0, math.pi))
        raise ValueError("URDF 中没有腕部相机")

    def limits(self):
        return [self._limits[name] for name in JOINTS]


def board_points(ids):
    ids = np.asarray(ids, float)
    return np.column_stack(((ids[:, 1] - 3.5) * SQUARE, -(ids[:, 0] - 3.5) * SQUARE, np.zeros(len(ids))))


ALL_IDS = np.array([[r, c] for r in range(N) for c in range(N)])
_FINE = (cv2.CALIB_CB_MARKER | cv2.CALIB_CB_LARGER | cv2.CALIB_CB_NORMALIZE_IMAGE
         | cv2.CALIB_CB_ACCURACY | cv2.CALIB_CB_EXHAUSTIVE)


def _index(meta, corners):
    """Canonical (row, col) of every detected corner from the three centre dots.

    The detector's own grid may be mirrored, so handedness comes from the pixels.
    Measured on this board from the printed side: of the two white dots next to the
    black dot, the board's centre square comes first and the other follows clockwise.
    Canonically the black dot sits one row above the centre, the other dot to its left.
    """
    white, black = np.argwhere(meta == 4), np.argwhere(meta == 3)
    if len(white) != 1 or len(black) != 2:
        return None
    white = white[0]
    d = black - white
    if (any(abs(k).sum() != 1 for k in d) or d[0] @ d[1] != 0
            or (np.vstack((black, white)).max(0) + 1 >= meta.shape).any()):
        return None
    centre = lambda cell: (corners[cell[0], cell[1]] + corners[cell[0] + 1, cell[1] + 1]) / 2
    a, b = centre(black[0]) - centre(white), centre(black[1]) - centre(white)
    down, left = (d[0], d[1]) if a[0] * b[1] - a[1] * b[0] > 0 else (d[1], d[0])
    rows, cols = np.mgrid[0:meta.shape[0], 0:meta.shape[1]]
    dr, dc = rows - (white[0] + .5), cols - (white[1] + .5)
    return np.stack((dr * down[0] + dc * down[1] + 2.5, 3.5 - dr * left[0] - dc * left[1]), -1)


def _detect_at(gray, scale):
    image = gray if scale == 1 else cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    try:
        ok, corners, meta = cv2.findChessboardCornersSBWithMeta(image, (3, 3), _FINE)
    except cv2.error:
        return None
    if not ok or corners is None or len(corners) != meta.size:
        return None
    ids = _index(meta, corners.reshape(*meta.shape, 2))
    if ids is None:
        return None
    ids = np.rint(ids).astype(int).reshape(-1, 2)
    px = ((corners.reshape(-1, 2) + .5) / scale - .5).astype(float)
    keep = ((ids >= 0) & (ids < N)).all(1)
    ids, px = ids[keep], px[keep]
    if len(ids) < 12 or len({tuple(i) for i in ids}) != len(ids):
        return None
    # A flat board maps to the image by one homography; a mislabelled grid does not.
    H, _ = cv2.findHomography(board_points(ids)[:, :2] * 1000, px)
    if H is None:
        return None
    back = cv2.perspectiveTransform((board_points(ids)[:, :2] * 1000).reshape(-1, 1, 2), H).reshape(-1, 2)
    if np.linalg.norm(back - px, axis=1).max() > 4.:
        return None
    return ids, px


def _spacing(ids, px):
    """Median pixel distance between neighbouring corners."""
    where = {tuple(i): p for i, p in zip(ids, px)}
    gaps = [np.linalg.norm(p - where[(r, c + 1)]) for (r, c), p in where.items() if (r, c + 1) in where]
    return float(np.median(gaps)) if gaps else 0.


def detect_with_scale(gray, prefer=None, last=None):
    """Find the board. Returns ((ids n x 2 int, pixels n x 2) or None, enlargement used).

    A board with small squares is detected on an enlarged image: below roughly 20 pixels
    per square the detector drops corners and can lose the centre dots. `prefer` is the
    enlargement that worked on the previous frame of the same camera. Passing `last`,
    that frame's corner pixels, searches only around them: several times faster and a
    little less exact, so it is for the live preview and never for a measurement.
    """
    if prefer and last is not None:
        lo, hi = last.min(0), last.max(0)
        pad = .45 * (hi - lo).max() + 12
        x0, y0 = np.maximum(np.floor(lo - pad), 0).astype(int)
        x1, y1 = np.minimum(np.ceil(hi + pad), [gray.shape[1], gray.shape[0]]).astype(int)
        found = _detect_at(np.ascontiguousarray(gray[y0:y1, x0:x1]), prefer)
        if found is not None and len(found[0]) >= min(len(last), 40):
            return (found[0], found[1] + [x0, y0]), prefer
    elif prefer and prefer > 1:
        found = _detect_at(gray, prefer)
        if found is not None and len(found[0]) >= 40:
            return found, prefer
    first = _detect_at(gray, 1)
    if first is not None:
        gap = _spacing(*first)
        if gap >= 22:
            return first, 1
        scale = int(min(4, max(2, round(28 / max(gap, 1)))))
        larger = _detect_at(gray, scale)
        return (larger, scale) if larger is not None and len(larger[0]) >= len(first[0]) else (first, 1)
    for scale in (3, 2):
        found = _detect_at(gray, scale)
        if found is not None:
            return found, scale
    return None, None


def detect(gray):
    """Find the board. Returns (ids, pixels) or None. Partial views are fine."""
    return detect_with_scale(gray)[0]


def guess_K(size, focal=None):
    w, h = size
    f = focal or .8 * w
    return np.array([[f, 0, (w - 1) / 2], [0, f, (h - 1) / 2], [0, 0, 1.]])


def project(K, dist, T_cam_board, ids):
    p = cv2.projectPoints(board_points(ids), rvec(T_cam_board[:3, :3]), T_cam_board[:3, 3], K, dist)[0]
    return p.reshape(-1, 2)


def pnp(K, dist, ids, px):
    """Planar pose with both IPPE candidates. Returns (T_cam_board, rms px, runner-up rms)."""
    obj, img = board_points(ids), np.asarray(px, float)
    n, rvecs, tvecs, errors = cv2.solvePnPGeneric(obj, img, K, dist, flags=cv2.SOLVEPNP_IPPE)
    found = []
    for r, t in zip(rvecs, tvecs):
        r, t = cv2.solvePnPRefineLM(obj, img, K, dist, r, t)
        T = transform(rot(r), t)
        found.append((float(np.sqrt(np.mean(np.sum((project(K, dist, T, ids) - img) ** 2, 1)))), T))
    found.sort(key=lambda item: item[0])
    return found[0][1], found[0][0], (found[1][0] if len(found) > 1 else math.inf)


def calibrate_camera(views, size, simple=False):
    """Intrinsics from several board views [(ids, px)]. Square pixels, radial k1 k2 only."""
    obj = [board_points(i).astype(np.float32) for i, _ in views]
    img = [np.asarray(p, np.float32) for _, p in views]
    flags = (cv2.CALIB_USE_INTRINSIC_GUESS | cv2.CALIB_FIX_ASPECT_RATIO | cv2.CALIB_ZERO_TANGENT_DIST
             | cv2.CALIB_FIX_K3)
    if simple:
        flags |= cv2.CALIB_FIX_PRINCIPAL_POINT | cv2.CALIB_FIX_K1 | cv2.CALIB_FIX_K2
    rms, K, dist, rvecs, tvecs = cv2.calibrateCamera(obj, img, tuple(size), guess_K(size), None, flags=flags)
    poses = [transform(rot(r), t) for r, t in zip(rvecs, tvecs)]
    return float(rms), K, dist.ravel()[:5], poses


def intrinsics_ok(K, size):
    w, h = size
    return (.4 * w < K[0, 0] < 2.5 * w and abs(K[0, 2] - w / 2) < .2 * w and abs(K[1, 2] - h / 2) < .2 * h)


def lm(residual, n, iterations=60):
    """Small Levenberg-Marquardt on a local step d of size n. `residual(d)` evaluates at
    the current estimate moved by d, `residual.accept(d)` folds an accepted step in."""
    r = residual(np.zeros(n))
    cost, lam = float(r @ r), 1e-3
    for _ in range(iterations):
        J = np.empty((len(r), n))
        for k in range(n):
            d = np.zeros(n)
            d[k] = 1e-6
            J[:, k] = (residual(d) - residual(-d)) / 2e-6
        A, g = J.T @ J, J.T @ r
        while True:
            step = np.linalg.solve(A + lam * np.diag(np.diag(A)) + 1e-12 * np.eye(n), -g)
            r2 = residual(step)
            c2 = float(r2 @ r2)
            if c2 < cost:
                break
            lam *= 4
            if lam > 1e9:
                return cost
        residual.accept(step)
        gain, cost, r, lam = cost - c2, c2, r2, max(lam / 3, 1e-9)
        if gain < 1e-9 * cost + 1e-15:
            break
    return cost


class HandEye:
    """Reprojection residual over X = T_gripper_camera and B = T_base_board."""

    def __init__(self, views, K, dist, X, B, prior=None):
        self.views = [(inv(T), board_points(ids), np.asarray(px, float)) for T, ids, px in views]
        self.K, self.dist, self.X, self.B, self.prior = K, dist, X.copy(), B.copy(), prior

    def moved(self, d):
        return perturb(self.X, d[:6]), perturb(self.B, d[6:])

    def __call__(self, d):
        X, B = self.moved(d)
        Xi, out = inv(X), []
        for A, points, px in self.views:
            T = Xi @ A @ B
            cam = points @ T[:3, :3].T + T[:3, 3]
            if cam[:, 2].min() < 1e-3:
                out.append(np.full(px.size, 1e3))
                continue
            p = cv2.projectPoints(cam, np.zeros(3), np.zeros(3), self.K, self.dist)[0].reshape(-1, 2)
            out.append((p - px).ravel())
        if self.prior is not None:
            p = self.prior
            D = inv(p["X"]) @ X
            out.append(p["weight"] * np.concatenate((
                rvec(D[:3, :3]) / p["rot"], D[:3, 3] / p["trans"],
                B[:2, 2] / p["tilt"], [(B[2, 3] - p["surface"]) / p["height"]])))
        return np.concatenate(out)

    def accept(self, d):
        self.X, self.B = self.moved(d)

    def view_rms(self):
        """Reprojection RMS per view in pixels, without the prior."""
        prior, self.prior = self.prior, None
        r = self(np.zeros(12))
        self.prior = prior
        out, k = [], 0
        for _, _, px in self.views:
            out.append(float(np.sqrt(np.mean(r[k:k + px.size] ** 2) * 2)))
            k += px.size
        return out


def mean_pose(poses):
    R = sum(T[:3, :3] for T in poses)
    U, _, Vt = np.linalg.svd(R)
    R = U @ np.diag([1, 1, np.linalg.det(U @ Vt)]) @ Vt
    return transform(R, np.mean([T[:3, 3] for T in poses], 0))


def hand_eye(grippers, cam_boards):
    """Closed-form T_gripper_camera candidates. Needs rotation about two axes."""
    out = []
    if len(grippers) < 3:
        return out
    for method in (cv2.CALIB_HAND_EYE_PARK, cv2.CALIB_HAND_EYE_DANIILIDIS, cv2.CALIB_HAND_EYE_TSAI):
        try:
            R, t = cv2.calibrateHandEye([T[:3, :3] for T in grippers], [T[:3, 3] for T in grippers],
                                        [T[:3, :3] for T in cam_boards], [T[:3, 3] for T in cam_boards],
                                        method=method)
        except cv2.error:
            continue
        if np.isfinite(R).all() and np.isfinite(t).all() and abs(np.linalg.det(R) - 1) < 1e-3:
            out.append(transform(R, t))
    return out


def planning_prior(nominal, surface=0.):
    """Loose knowledge used only while choosing views: the camera is roughly where the
    URDF says, and the board lies flat on the surface the arm stands on."""
    return dict(X=nominal, rot=.6, trans=.06, tilt=.1, height=.03, surface=surface, weight=30.)


def solve_arm(samples, K, dist, nominal, prior=None, starts=()):
    """samples: [(T_base_gripper, ids, px)]. Returns dict with X, B and quality numbers."""
    cam_boards = [pnp(K, dist, ids, px)[0] for _, ids, px in samples]
    grippers = [T for T, _, _ in samples]
    best = None
    for X0 in [nominal, *starts] + ([] if prior else hand_eye(grippers, cam_boards)):
        B0 = mean_pose([G @ X0 @ C for G, C in zip(grippers, cam_boards)])
        problem = HandEye(samples, K, dist, X0, B0, prior)
        cost = lm(problem, 12)
        if best is None or cost < best[0]:
            best = (cost, problem)
    problem = best[1]
    per_view = problem.view_rms()
    # Where each view alone puts the board centre, against the joint answer.
    scatter = [float(np.linalg.norm((G @ problem.X @ C)[:3, 3] - problem.B[:3, 3]))
               for G, C in zip(grippers, cam_boards)]
    return dict(X=problem.X, B=problem.B, view_rms_px=per_view,
                rms_px=float(np.sqrt(np.mean(np.square(per_view)))),
                scatter_m=scatter, cam_boards=cam_boards)


def leave_one_out(samples, K, dist, solution):
    """Board pose in base when each view is dropped in turn."""
    out = []
    for skip in range(len(samples)):
        rest = [s for k, s in enumerate(samples) if k != skip]
        problem = HandEye(rest, K, dist, solution["X"], solution["B"])
        lm(problem, 12, iterations=15)
        out.append((problem.X, problem.B))
    return out


def flat_pose(T, up=(0, 0, 1)):
    """Split a pose into position, yaw about `up`, and the tilt of its Z axis away from up."""
    tilt = math.acos(max(-1., min(1., float(T[:3, 2] @ np.asarray(up, float)))))
    return T[:3, 3].copy(), yaw_of(T), tilt
