// The workstation seen from above, plus a close view of the cleft, drawn from what the server reports:
// arm tool positions (millimetres, RUA's world frame), what each gripper holds, where the sponge and the
// wipes are, and how much peanut butter is left in each segment of the cleft.
//
// World frame: +X forward (up on the screen), +Y left (left on the screen), origin at the base of the right arm.
// The drawing is centred between the two bases.
// The cleft runs left to right in both poses: on the face toward the arms when the model lies on its side,
// on top when it lies face down.

import { standLayout, supplyPose, supplySize } from "./workstation.js";

const INK = "#17202a";
const MUTED = "#6b7785";
const COLORS = {
  table: "#efe7da",
  grid: "#e3d9c8",
  orange: "#ec6d09",
  blue: "#233d92",
  sheet: "#2454c4",
  wipe: "#ffffff",
  sponge: "#f6ce3e",
  spongeUsed: "#cea046",
  model: "#f2c6a3",
  modelEdge: "#bd9072",
  soil: "#8c5822",
  left: "#2563eb",
  right: "#0f766e",
  halt: "#c62828",
};

export function createSim(canvas) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  const MAP = { x: 10, y: 10, w: 500, h: H - 20 }; // top view
  const SIDE = { x: 528, y: 10, w: W - 538, h: H - 20 }; // cleft close-up
  let scene = null;
  let layout = null; // derived on the server: the model's box, the ends of the cleft, the size of the paper sheet
  let arms = null;
  let world = null;
  let status = { phase: "idle" };

  const scale = 0.74;
  const centreY = () => (scene ? (scene.bases.left[1] + scene.bases.right[1]) / 2 : 0);
  const mapX = (y) => MAP.x + MAP.w / 2 - (y - centreY()) * scale;
  const mapY = (x) => MAP.y + MAP.h - 46 - x * scale;

  function label(text, x, y, { color = MUTED, align = "center", size = 12, bold = false } = {}) {
    ctx.font = `${bold ? "600 " : ""}${size}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
  }

  /** A rectangle given by its centre and its size along X and along Y, in millimetres. */
  function rectWorld(cx, cy, sx, sy, fill, stroke, lineWidth = 2) {
    const x = mapX(cy + sy / 2);
    const y = mapY(cx + sx / 2);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, sy * scale, sx * scale);
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.strokeRect(x, y, sy * scale, sx * scale);
    }
  }

  function drawObject(object, x, y) {
    const used = object.load > 0.04;
    const [sx, sy, sz] = supplySize(scene, object.kind);
    const { pitch, yaw } = supplyPose(scene, object, arms, world.objects);
    const w = (yaw ? sx : sy) * scale;
    const h = (yaw ? sy : sx * Math.abs(Math.cos(pitch)) + sz * Math.abs(Math.sin(pitch))) * scale;
    const sponge = object.kind === "sponge";
    ctx.fillStyle = sponge ? (used ? COLORS.spongeUsed : COLORS.sponge) : COLORS.wipe;
    ctx.beginPath();
    ctx.roundRect(x - w / 2, y - h / 2, w, h, sponge ? 3 : 8);
    ctx.fill();
    ctx.strokeStyle = sponge ? "#a27c16" : "#9aa5b1";
    ctx.lineWidth = 1;
    ctx.stroke();
    if (sponge) {
      ctx.fillStyle = "#174739";
      ctx.fillRect(x - w / 2 + 1, y - h / 2 + (pitch ? h * 0.72 : 2), w - 2, pitch ? h * 0.25 : h - 6);
    } else {
      ctx.beginPath();
      ctx.moveTo(x - 6, y + 1);
      ctx.bezierCurveTo(x - 1, y - 9, x - 2, y + 10, x + 6, y - 2);
      ctx.stroke();
    }
  }

  function drawMap() {
    ctx.fillStyle = COLORS.table;
    ctx.fillRect(MAP.x, MAP.y, MAP.w, MAP.h);
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    const firstLine = Math.ceil((centreY() - 330) / 100) * 100;
    for (let mm = firstLine; mm <= centreY() + 330; mm += 100) {
      ctx.beginPath();
      ctx.moveTo(mapX(mm), MAP.y);
      ctx.lineTo(mapX(mm), MAP.y + MAP.h);
      ctx.stroke();
    }
    for (let mm = 0; mm <= 500; mm += 100) {
      ctx.beginPath();
      ctx.moveTo(MAP.x, mapY(mm));
      ctx.lineTo(MAP.x + MAP.w, mapY(mm));
      ctx.stroke();
    }
    label("Top view · 100 mm grid · up is forward, left is left", MAP.x + MAP.w - 8, MAP.y + MAP.h - 8, { align: "right", size: 11 });
    if (!scene || !layout) return;
    const m = scene.model;
    const c = layout.cleft;

    // The model and the line of the cleft. Lying on its side, the cleft is on the face toward the arms, so
    // from above it shows on that edge; face down, it runs across the top.
    const [x0, y0] = c.box.min;
    const [x1, y1] = c.box.max;
    const stand = standLayout(m);
    ctx.strokeStyle = "#237862";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(mapX(stand.y), mapY(stand.x), stand.r * scale, 0, Math.PI * 2);
    for (let i = 0; i < 6; i++) {
      const angle = i * Math.PI / 3;
      ctx.moveTo(mapX(stand.y), mapY(stand.x));
      ctx.lineTo(mapX(stand.y + stand.r * Math.sin(angle)), mapY(stand.x + stand.r * Math.cos(angle)));
    }
    ctx.stroke();
    ctx.fillStyle = COLORS.model;
    ctx.beginPath();
    ctx.roundRect(mapX(y1), mapY(x1), (y1 - y0) * scale, (x1 - x0) * scale, c.prone ? 20 : [5, 5, 20, 20]);
    ctx.fill();
    ctx.strokeStyle = COLORS.modelEdge;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.strokeStyle = world && world.residue > 3 ? COLORS.soil : COLORS.modelEdge;
    ctx.lineWidth = 6;
    ctx.lineCap = "butt";
    ctx.beginPath();
    ctx.moveTo(mapX(c.startY), mapY(m.cleftX) + (c.prone ? 0 : 2));
    ctx.lineTo(mapX(c.endY), mapY(m.cleftX) + (c.prone ? 0 : 2));
    ctx.stroke();
    const modelMidY = (y0 + y1) / 2;
    label(c.prone ? "Model · face down" : "Model · side", mapX(modelMidY), mapY(x1) + 18, { color: INK, bold: true });


    for (const [box, color, text] of [
      [scene.tray, COLORS[scene.tray?.color] ?? COLORS.orange, "Tray · hand-over"],
      [scene.wasteBox, COLORS[scene.wasteBox?.color] ?? COLORS.blue, "Waste box · used"],
    ]) {
      if (!box) continue;
      rectWorld(box.center[0], box.center[1], box.size[0], box.size[1], `${color}22`, color);
      label(text, mapX(box.center[1]), mapY(box.center[0] - box.size[0] / 2) + 14, { color, size: 11, bold: true });
    }

    // The supplies wait to the left of the left arm: the sponge, then the wipes in a row running forward.
    if (scene.sponge?.supply && scene.wipes?.supply) {
      const last = scene.wipes.supply[0] + (scene.wipes.count - 1) * scene.wipes.spacing;
      const x0s = Math.min(scene.sponge.supply[0], scene.wipes.supply[0]) - 50;
      const x1s = Math.max(scene.sponge.supply[0], last) + 35;
      const ys = (scene.sponge.supply[1] + scene.wipes.supply[1]) / 2;
      rectWorld((x0s + x1s) / 2, ys, x1s - x0s, 80, "#8a8f9822", "#8a8f98");
      label("Supplies", mapX(ys), mapY(x0s) + 14, { size: 11, bold: true });
    }

    for (const object of world?.objects ?? []) {
      if (!object.heldBy) drawObject(object, mapX(object.pos[1]), mapY(object.pos[0]));
    }

    for (const name of ["left", "right"]) {
      const arm = arms?.[name];
      if (!arm) continue;
      const base = scene.bases[name];
      const color = COLORS[name];
      const bx = mapX(base[1]);
      const by = mapY(base[0]);
      const gx = mapX(arm.pos[1]);
      const gy = mapY(arm.pos[0]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 9;
      ctx.lineCap = "round";
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(gx, gy);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(bx, by, 13, 0, Math.PI * 2);
      ctx.fill();
      label(name === "left" ? "Left arm" : "Right arm", bx, by + 30, { color, bold: true });

      const held = world?.objects.find((object) => object.heldBy === name);
      if (held) {
        // The pad leads the gripper along the approach direction.
        const reach = held.kind === "sponge" ? scene.sponge.reach : scene.wipes.reach;
        drawObject(held, gx, gy - (arm.approach?.[0] ?? 0) * reach * scale * 0.6);
      }
      // Gripper: two jaws whose gap follows the opening.
      const gap = 5 + arm.gripper * 11;
      ctx.fillStyle = status.phase === "paused" ? COLORS.halt : color;
      ctx.fillRect(gx - gap - 5, gy - 9, 5, 18);
      ctx.fillRect(gx + gap, gy - 9, 5, 18);
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.arc(gx, gy, 3, 0, Math.PI * 2);
      ctx.fill();
      label(`Z ${Math.round(arm.pos[2])} mm`, gx, gy + 24, { color, size: 11 });
    }
  }

  /** The cleft seen the way the pad meets it: from the front when side-lying, from above when face down. */
  function drawCleft() {
    ctx.fillStyle = "#fff";
    ctx.fillRect(SIDE.x, SIDE.y, SIDE.w, SIDE.h);
    ctx.strokeStyle = "#dde3ea";
    ctx.lineWidth = 1;
    ctx.strokeRect(SIDE.x + 0.5, SIDE.y + 0.5, SIDE.w - 1, SIDE.h - 1);
    const cx = SIDE.x + SIDE.w / 2;
    if (!scene || !layout) {
      label("Cleft close-up", cx, SIDE.y + 18, { color: INK, bold: true });
      return;
    }
    const m = scene.model;
    const c = layout.cleft;
    label(c.prone ? "Groove · top view" : "Groove · front view", cx, SIDE.y + 18, { color: INK, bold: true });
    label(c.prone ? "Face-down fixture" : "Side-lying fixture", cx, SIDE.y + 34, { size: 10 });

    // The groove is drawn across the panel. The left of the screen is the robot's left (+Y).
    const cy = SIDE.y + SIDE.h / 2 - 20;
    const half = SIDE.w / 2 - 22;
    const span = Math.abs(c.endY - c.startY);
    const k = (half * 2) / span;
    const midY = (c.startY + c.endY) / 2;
    const yToX = (y) => cx - (y - midY) * k;

    for (const sign of [-1, 1]) {
      const shade = ctx.createLinearGradient(0, cy, 0, cy + sign * 64);
      shade.addColorStop(0, "#ab7654");
      shade.addColorStop(0.28, COLORS.model);
      shade.addColorStop(0.7, "#f8dabe");
      shade.addColorStop(1, "#dfae8c");
      ctx.fillStyle = shade;
      ctx.beginPath();
      ctx.roundRect(SIDE.x + 6, cy, SIDE.w - 12, sign * 64, 14);
      ctx.fill();
    }

    const soil = world?.soil ?? [];
    soil.forEach((amount, i) => {
      if (amount < 0.02) return;
      const a = yToX(c.startY + (i / soil.length) * (c.endY - c.startY));
      const b = yToX(c.startY + ((i + 1) / soil.length) * (c.endY - c.startY));
      const t = (i + 0.5) / soil.length;
      const thick = (2 + 6 * amount) * (0.8 + 0.18 * Math.sin(21 * t));
      ctx.globalAlpha = 0.74 * amount * Math.min(1, t * 7, (1 - t) * 7);
      const film = ctx.createLinearGradient(0, cy - thick, 0, cy + thick);
      film.addColorStop(0, COLORS.soil + "00");
      film.addColorStop(0.5, COLORS.soil);
      film.addColorStop(1, COLORS.soil + "00");
      ctx.fillStyle = film;
      ctx.fillRect(Math.min(a, b), cy - thick, Math.abs(b - a) + 0.5, thick * 2);
    });
    ctx.globalAlpha = 1;

    // Which way the strokes go.
    const from = yToX(c.startY);
    const to = yToX(c.endY);
    label("start", from, cy + 84, { size: 11 });
    label("end", to, cy + 84, { size: 11 });
    ctx.strokeStyle = MUTED;
    ctx.fillStyle = MUTED;
    ctx.lineWidth = 1.5;
    const dir = Math.sign(to - from);
    ctx.beginPath();
    ctx.moveTo(from + dir * 18, cy + 80);
    ctx.lineTo(to - dir * 18, cy + 80);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(to - dir * 18, cy + 80);
    ctx.lineTo(to - dir * 26, cy + 75);
    ctx.lineTo(to - dir * 26, cy + 85);
    ctx.fill();
    label(scene.wipeOnly ? "Wet wipe ↔ ×3" : scene.flow === "fixed" ? "Sponge →   ·   Wet wipe ↔ ×3" : "every stroke goes this way", cx, cy + 102, { size: 10 });

    // The pad, when the right gripper is at the cleft.
    const arm = arms?.right;
    const pad = world?.objects.find((object) => object.heldBy === "right");
    const along = arm ? (c.prone ? -(arm.approach?.[2] ?? 0) : arm.approach?.[0] ?? 0) : 0;
    const offLine = arm ? Math.abs((c.prone ? arm.pos[0] : arm.pos[2]) - (c.prone ? m.cleftX : m.cleftZ)) : Infinity;
    if (arm && pad && along > 0.3 && offLine < 40 && arm.pos[1] > Math.min(c.startY, c.endY) - 40 && arm.pos[1] < Math.max(c.startY, c.endY) + 40) {
      const reach = pad.kind === "sponge" ? scene.sponge.reach : scene.wipes.reach;
      const gapMm = c.prone ? arm.pos[2] - reach - m.cleftZ : m.cleftX - (arm.pos[0] + reach); // positive: still in the air
      const x = yToX(arm.pos[1]);
      const width = pad.kind === "sponge" ? 30 : 20;
      ctx.globalAlpha = world.contact ? 0.92 : 0.45;
      ctx.fillStyle = pad.kind === "sponge" ? COLORS.sponge : COLORS.wipe;
      ctx.fillRect(x - width / 2, cy - 34, width, 68);
      ctx.strokeStyle = world.contact ? COLORS.right : "#9aa5b1";
      ctx.lineWidth = world.contact ? 3 : 1;
      ctx.strokeRect(x - width / 2, cy - 34, width, 68);
      ctx.globalAlpha = 1;
      label(world.contact ? "pad on the surface" : `pad ${Math.max(0, Math.round(gapMm))} mm off the surface`, cx, SIDE.y + 58, { color: world.contact ? COLORS.right : MUTED, size: 11, bold: world.contact });
    } else {
      label(pad ? "pad is not at the cleft" : "right gripper holds nothing", cx, SIDE.y + 58, { size: 11 });
    }

    const residue = world?.residue ?? 100;
    label(`Peanut butter left: ${residue}%`, cx, SIDE.y + SIDE.h - 34, { color: residue > 8 ? COLORS.soil : COLORS.right, size: 15, bold: true });
    label("Simulated residue", cx, SIDE.y + SIDE.h - 14, { size: 10 });
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    drawMap();
    drawCleft();
  }

  draw();
  return {
    setScene(nextScene, nextLayout) {
      scene = nextScene;
      layout = nextLayout;
      draw();
    },
    update(next) {
      if (next.arms) arms = next.arms;
      if (next.world) world = next.world;
      if (next.status) status = next.status;
      draw();
    },
  };
}
