"""Draw the solved layout as one SVG: a top view and a side view, origin at the ran base."""
import math

import numpy as np

INK, MUTED, GRID = "#1f2d36", "#6b7c86", "#dfe6ea"
COLOURS = dict(ran="#c2410c", ze="#1d4ed8", overview="#047857", board="#111827")


def _matrix(entry):
    return np.array(entry["matrix"])


def _view(parts, title, axes, items, box, origin, scale, flip, ground=False):
    """One orthographic panel. axes = indices of the world axes drawn right and up."""
    x0, y0, w, h = box
    a, b = axes

    def at(p):
        u = p[a] * (-1 if flip else 1)
        return x0 + origin[0] + u * scale, y0 + origin[1] - p[b] * scale

    parts.append(f'<rect x="{x0}" y="{y0}" width="{w}" height="{h}" rx="10" fill="#fff" stroke="{GRID}"/>')
    parts.append(f'<text x="{x0 + 14}" y="{y0 + 24}" font-size="14" font-weight="600" fill="{INK}">{title}</text>')
    # 100 mm grid
    for k in range(-10, 11):
        gx, gy = x0 + origin[0] + k * .1 * scale, y0 + origin[1] - k * .1 * scale
        if x0 < gx < x0 + w:
            parts.append(f'<line x1="{gx:.1f}" y1="{y0 + 34}" x2="{gx:.1f}" y2="{y0 + h - 8}" stroke="{GRID}"/>')
        if y0 + 34 < gy < y0 + h - 8:
            parts.append(f'<line x1="{x0 + 8}" y1="{gy:.1f}" x2="{x0 + w - 8}" y2="{gy:.1f}" stroke="{GRID}"/>')
    labels = []
    if ground:
        gy = y0 + origin[1]
        parts.append(f'<line x1="{x0 + 8}" y1="{gy:.1f}" x2="{x0 + w - 8}" y2="{gy:.1f}" stroke="{MUTED}" stroke-width="1.5"/>')
    for name, kind, T, label in items:
        colour = COLOURS[name.split("_")[0]]
        p = at(T[:3, 3])
        if kind == "base":
            parts.append(f'<circle cx="{p[0]:.1f}" cy="{p[1]:.1f}" r="7" fill="{colour}"/>')
            for axis, dash in ((0, ""), (1, ' stroke-dasharray="4 3"')):
                q = at(T[:3, 3] + T[:3, axis] * .07)
                parts.append(f'<line x1="{p[0]:.1f}" y1="{p[1]:.1f}" x2="{q[0]:.1f}" y2="{q[1]:.1f}" '
                             f'stroke="{colour}" stroke-width="2.5"{dash}/>')
        elif kind == "board":
            half = 4.5 * .012
            corners = [at(T[:3, 3] + T[:3, 0] * sx * half + T[:3, 1] * sy * half)
                       for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
            points = " ".join(f"{c[0]:.1f},{c[1]:.1f}" for c in corners)
            parts.append(f'<polygon points="{points}" fill="#e5e7eb" stroke="{colour}" stroke-width="1.5"/>')
            q = at(T[:3, 3] + T[:3, 0] * half)
            parts.append(f'<line x1="{p[0]:.1f}" y1="{p[1]:.1f}" x2="{q[0]:.1f}" y2="{q[1]:.1f}" stroke="{colour}"/>')
        else:  # camera: a small body and its line of sight
            far = T[:3, 3] + T[:3, 2] * .09
            side = max((T[:3, 0], T[:3, 1]), key=lambda v: math.hypot(v[a], v[b]))
            wing = side * .035
            tri = [at(T[:3, 3]), at(far + wing), at(far - wing)]
            points = " ".join(f"{c[0]:.1f},{c[1]:.1f}" for c in tri)
            parts.append(f'<polygon points="{points}" fill="{colour}" fill-opacity=".18" stroke="{colour}"/>')
            parts.append(f'<rect x="{p[0] - 5:.1f}" y="{p[1] - 5:.1f}" width="10" height="10" rx="2" fill="{colour}"/>')
        if label:
            labels.append((p, label, colour))
    # Labels go on last, each in the first spot near its mark that is still free.
    taken = []
    for p, label, colour in labels:
        width = sum(12 if ord(ch) > 255 else 7 for ch in label)
        for dx, dy in ((11, -9), (-11 - width, -9), (11, 19), (-11 - width, 19), (11, -25), (-11 - width, -25),
                       (11, 35), (-11 - width, 35), (-width / 2, -41), (-width / 2, 51)):
            box = (p[0] + dx, p[1] + dy - 12, p[0] + dx + width, p[1] + dy + 3)
            inside = x0 + 6 < box[0] and box[2] < x0 + w - 6 and y0 + 30 < box[1] and box[3] < y0 + h - 4
            if inside and all(box[2] < t[0] or t[2] < box[0] or box[3] < t[1] or t[3] < box[1] for t in taken):
                break
        taken.append(box)
        parts.append(f'<text x="{box[0]:.1f}" y="{box[3] - 3:.1f}" font-size="12" fill="{colour}" '
                     f'font-weight="600" stroke="#fff" stroke-width="3" paint-order="stroke">{label}</text>')


def svg(result):
    ze, board, cam = _matrix(result["ze_base"]), _matrix(result["board"]), _matrix(result["overview_camera"])
    ran_wrist, ze_wrist = _matrix(result["ran_wrist_first"]), _matrix(result["ze_wrist_first"])
    items = [("ran", "base", np.eye(4), "ran 基座（原点）"), ("ze", "base", ze, "ze 基座"),
             ("board", "board", board, "标定板"), ("overview", "camera", cam, "D405"),
             ("ran_wrist", "camera", ran_wrist, "ran 腕部相机"), ("ze_wrist", "camera", ze_wrist, "ze 腕部相机")]
    points = np.array([T[:3, 3] for _, _, T, _ in items])
    span = max(np.ptp(points[:, 0]), np.ptp(points[:, 1]), .3) + .22
    scale = 430 / span
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 980 760" font-family="system-ui, sans-serif">',
             '<rect width="980" height="760" fill="#f6f8f9"/>']
    # Top view as the operator stands behind the arms: +X forward is up, +Y left is left.
    cx, cy = (points[:, 1].max() + points[:, 1].min()) / 2, (points[:, 0].max() + points[:, 0].min()) / 2
    _view(parts, "俯视图（从上往下看，上方是手臂正前方 +X，左边是 +Y）", (1, 0), items, (20, 20, 600, 500),
          (300 + cx * scale, 265 + cy * scale), scale, True)
    cz = (points[:, 2].max() + points[:, 2].min()) / 2
    side = min(scale, 140 / max(np.ptp(points[:, 2]), .1))
    _view(parts, "侧视图（从 ran 右侧看，右方是 +X，上方是 +Z，粗线是 ran 基座所在平面）", (0, 2), items, (20, 535, 600, 205),
          (300 - cy * side, 120 + cz * side), side, False, ground=True)
    rows = [("ze 基座", result["ze_base"], COLOURS["ze"]), ("D405 镜头中心", result["overview_camera"], COLOURS["overview"]),
            ("标定板中心", result["board"], COLOURS["board"])]
    y = 48
    parts.append(f'<text x="645" y="{y}" font-size="15" font-weight="700" fill="{INK}">以 ran 基座为原点（毫米）</text>')
    for name, entry, colour in rows:
        y += 34
        x, yy, z = entry["xyz_mm"]
        parts.append(f'<text x="645" y="{y}" font-size="13" font-weight="600" fill="{colour}">{name}</text>')
        parts.append(f'<text x="645" y="{y + 18}" font-size="13" fill="{INK}">X {x:+.1f}　Y {yy:+.1f}　Z {z:+.1f}</text>')
        angles = (f'光轴朝向 {entry["heading_deg"]:+.1f}°　俯角 {entry["down_deg"]:.1f}°' if "down_deg" in entry else
                  f'朝向 {entry["yaw_deg"]:+.2f}°　倾斜 {entry["tilt_deg"]:.2f}°')
        parts.append(f'<text x="645" y="{y + 36}" font-size="12" fill="{MUTED}">{angles}</text>')
        y += 40
    y += 30
    parts.append(f'<text x="645" y="{y}" font-size="13" font-weight="600" fill="{INK}">实线 = 各自的 +X，虚线 = +Y</text>')
    parts.append(f'<text x="645" y="{y + 20}" font-size="12" fill="{MUTED}">网格每格 100 毫米</text>')
    parts.append(f'<text x="645" y="{y + 38}" font-size="12" fill="{MUTED}">腕部相机画在你摆的第一个姿态</text>')
    q = result["quality"]
    y += 74
    parts.append(f'<text x="645" y="{y}" font-size="13" font-weight="600" fill="{INK}">一致性</text>')
    for line in (f'ran 各视角板位置散布 {q["ran"]["board_scatter_mm"]} 毫米',
                 f'ze 各视角板位置散布 {q["ze"]["board_scatter_mm"]} 毫米',
                 f'去掉任一视角最多变动 {q["leave_one_out"]["max_shift_mm"]} 毫米'):
        y += 19
        parts.append(f'<text x="645" y="{y}" font-size="12" fill="{MUTED}">{line}</text>')
    parts.append("</svg>")
    return "\n".join(parts)
