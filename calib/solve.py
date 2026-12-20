"""Turn the captured views into one answer in the ran base frame."""
import math

import numpy as np

from . import geometry as g
from .plan import MINIMUM

WORLD = "ran"  # world origin = ran base_link: +X forward, +Y left, +Z up


def camera_model(views, size):
    """Full intrinsics, falling back to a plain pinhole when the views cannot support more."""
    rms, K, dist, poses = g.calibrate_camera(views, size)
    simple = not g.intrinsics_ok(K, size) or abs(dist[0]) > 1.5
    if simple:
        rms, K, dist, poses = g.calibrate_camera(views, size, simple=True)
    # Largest angle between board normals: tilt variety is what pins the focal length.
    normals = [T[:3, 2] for T in poses]
    spread = max((math.acos(max(-1., min(1., float(a @ b)))) for a in normals for b in normals), default=0.)
    return dict(K=K, dist=dist, rms_px=rms, simple=bool(simple), views=len(views),
                tilt_spread_deg=math.degrees(spread))


def solve_one_arm(kin, samples, size, start=None):
    """samples: [(q, ids, px)]. Intrinsics from vision alone, then mount and board pose."""
    if len(samples) < MINIMUM:
        raise ValueError(f"有效视角只有 {len(samples)} 个，至少需要 {MINIMUM} 个")
    camera = camera_model([(ids, px) for _, ids, px in samples], size)
    data = [(kin.fk(q), ids, px) for q, ids, px in samples]
    nominal = kin.nominal_camera()
    starts = [] if start is None else [start]
    solution = g.solve_arm(data, camera["K"], camera["dist"], nominal, starts=starts)
    # One refit without views that disagree badly with the rest (a bumped arm, a blurred frame).
    rms = np.array(solution["view_rms_px"])
    keep = rms <= max(3 * np.median(rms), 2.)
    dropped = int((~keep).sum())
    if dropped and keep.sum() >= MINIMUM:
        data = [d for d, k in zip(data, keep) if k]
        solution = g.solve_arm(data, camera["K"], camera["dist"], nominal, starts=[solution["X"]])
    loo = g.leave_one_out(data, camera["K"], camera["dist"], solution)
    return dict(camera=camera, X=solution["X"], B=solution["B"], rms_px=solution["rms_px"],
                view_rms_px=solution["view_rms_px"], scatter_mm=[1000 * v for v in solution["scatter_m"]],
                dropped=dropped, used=len(data), loo=loo,
                first_camera=data[0][0] @ solution["X"])


def describe(T):
    xyz, yaw, tilt = g.flat_pose(T)
    return dict(xyz_mm=[round(1000 * float(v), 1) for v in xyz], yaw_deg=round(math.degrees(yaw), 2),
                tilt_deg=round(math.degrees(tilt), 2), matrix=[[float(v) for v in row] for row in T])


def describe_camera(T):
    """A camera pose, plus where its optical axis points: heading in the XY plane
    (0 = +X, 90 = +Y) and how far below horizontal it looks."""
    out, axis = describe(T), T[:3, 2]
    out.update(heading_deg=round(math.degrees(math.atan2(axis[1], axis[0])), 2),
               down_deg=round(math.degrees(math.asin(max(-1., min(1., -float(axis[2]))))), 2))
    return out


def solve(kins, arm_samples, size, overview, overview_board, starts=None):
    """Everything in the ran base frame.

    kins: {name: geometry.Arm}; arm_samples: {name: [(q, ids, px)]} for ran and ze;
    size: (width, height) of the wrist images, or {name: (width, height)};
    overview: camera_model() of the fixed camera, from hand-held board views;
    overview_board: (ids, px) of the board lying where the arms saw it.
    """
    sizes = size if isinstance(size, dict) else dict(ran=size, ze=size)
    arms = {name: solve_one_arm(kins[name], arm_samples[name], sizes[name], (starts or {}).get(name))
            for name in ("ran", "ze")}
    ran, ze = arms["ran"], arms["ze"]
    T_ran_board = ran["B"]
    T_ran_ze = ran["B"] @ g.inv(ze["B"])
    T_cam_board, rms, runner_up = g.pnp(overview["K"], overview["dist"], *overview_board)
    T_ran_overview = T_ran_board @ g.inv(T_cam_board)

    # How much the answer moves when any single view is left out.
    variants = [B @ g.inv(ze["B"]) for _, B in ran["loo"]] + [ran["B"] @ g.inv(B) for _, B in ze["loo"]]
    shift = max(float(np.linalg.norm(T[:3, 3] - T_ran_ze[:3, 3])) for T in variants) * 1000
    turn = max(abs(math.degrees(g.yaw_of(T) - g.yaw_of(T_ran_ze))) for T in variants)

    result = dict(
        world="ran base_link：+X 向前，+Y 向左，+Z 向上，单位毫米和度",
        square_mm=g.SQUARE * 1000, image_sizes={name: list(v) for name, v in sizes.items()},
        ze_base=describe(T_ran_ze), board=describe(T_ran_board), overview_camera=describe_camera(T_ran_overview),
        ran_wrist_mount=describe(ran["X"]), ze_wrist_mount=describe(ze["X"]),
        ran_wrist_first=describe_camera(ran["first_camera"]),
        ze_wrist_first=describe_camera(T_ran_ze @ ze["first_camera"]),
        cameras={name: dict(fx=float(c["K"][0, 0]), fy=float(c["K"][1, 1]), cx=float(c["K"][0, 2]),
                            cy=float(c["K"][1, 2]), dist=[float(v) for v in c["dist"]],
                            rms_px=round(c["rms_px"], 3), views=c["views"], simple_model=c["simple"],
                            tilt_spread_deg=round(c["tilt_spread_deg"], 1))
                 for name, c in (("ran_wrist", ran["camera"]), ("ze_wrist", ze["camera"]), ("overview", overview))},
        quality=dict(
            ran=dict(views=ran["used"], dropped=ran["dropped"], reprojection_px=round(ran["rms_px"], 2),
                     board_scatter_mm=round(float(np.sqrt(np.mean(np.square(ran["scatter_mm"])))), 2)),
            ze=dict(views=ze["used"], dropped=ze["dropped"], reprojection_px=round(ze["rms_px"], 2),
                    board_scatter_mm=round(float(np.sqrt(np.mean(np.square(ze["scatter_mm"])))), 2)),
            leave_one_out=dict(max_shift_mm=round(shift, 2), max_yaw_deg=round(turn, 3)),
            base_tilt_deg=round(math.degrees(g.flat_pose(T_ran_ze)[2]), 2),
            board_tilt_deg=round(math.degrees(g.flat_pose(T_ran_board)[2]), 2),
            overview=dict(reprojection_px=round(rms, 3), flipped_px=round(runner_up, 3))))
    result["verdict"], result["notes"] = judge(result)
    return result


def judge(result):
    """Plain-language verdict. Thresholds are engineering judgement, not measured limits."""
    q, notes, level = result["quality"], [], 0

    def flag(severity, text):
        nonlocal level
        level = max(level, severity)
        notes.append(text)

    for name, c in result["cameras"].items():
        if c["rms_px"] > 1.2:
            flag(2, f"{name} 内参重投影误差 {c['rms_px']} 像素，偏大，画面可能模糊或板子在动")
        elif c["rms_px"] > .7:
            flag(1, f"{name} 内参重投影误差 {c['rms_px']} 像素，略大")
        if c["simple_model"]:
            flag(1, f"{name} 的视角变化不足以估计畸变，按无畸变针孔模型处理")
        if c["tilt_spread_deg"] < 20:
            flag(1, f"{name} 的倾角变化只有 {c['tilt_spread_deg']}°，焦距估计偏弱")
    for name in ("ran", "ze"):
        a = q[name]
        if a["board_scatter_mm"] > 8:
            flag(2, f"{name} 各视角算出的板位置相差 {a['board_scatter_mm']} 毫米，手臂标定或关节读数有问题")
        elif a["board_scatter_mm"] > 4:
            flag(1, f"{name} 各视角算出的板位置相差 {a['board_scatter_mm']} 毫米")
        if a["dropped"]:
            flag(1, f"{name} 有 {a['dropped']} 个视角与其余不一致，已剔除")
    if q["leave_one_out"]["max_shift_mm"] > 6:
        flag(2, f"去掉任一视角后结果最多变动 {q['leave_one_out']['max_shift_mm']} 毫米，不稳定")
    elif q["leave_one_out"]["max_shift_mm"] > 3:
        flag(1, f"去掉任一视角后结果最多变动 {q['leave_one_out']['max_shift_mm']} 毫米")
    if q["base_tilt_deg"] > 3:
        flag(2, f"两基座之间算出 {q['base_tilt_deg']}° 倾斜，同一张桌上不应出现")
    elif q["base_tilt_deg"] > 1.5:
        flag(1, f"两基座之间算出 {q['base_tilt_deg']}° 倾斜")
    if q["overview"]["flipped_px"] < 2 * q["overview"]["reprojection_px"] + .3:
        flag(1, "D405 离板太远或太正，位姿有翻转歧义，建议让它更斜、更近地看板")
    return ("good", "usable", "redo")[level], notes
