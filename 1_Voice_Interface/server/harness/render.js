// Camera pictures for the stand-in robot. With no hardware there are no cameras, yet the planner is meant to
// judge from images, so the stand-in draws what each camera would roughly see from the simulated scene:
// a pinhole view of the two boxes, the wipe, the sponge, the model and whatever peanut butter is left on it,
// and the two grippers. The same surfaces as WebGL, encoded as JPEG, sent to the model like real frames.
import jpeg from "jpeg-js";
import { furniture, overviewCamera, stainAt, supplyParts, supplyPose, supplyTint, wristFovY } from "../../web/workstation.js";


const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => {
  const n = Math.hypot(...a) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};

const rgb = (color) => [color >> 16, (color >> 8) & 255, color & 255];
const soilColor = rgb(0x91582f);
const cache = new WeakMap();

// The local planner has tool poses rather than joint angles. Keep its approximate
// links distinct from the detailed URDF arms that run in the browser.
function link(start, end, radius, color, tipRadius = radius) {
  const axis = unit(sub(end, start));
  const x = unit(cross(axis, Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
  const y = cross(axis, x);
  const points = [];
  const index = [];
  for (let i = 0; i < 10; i++) {
    const a = Math.PI * i / 5;
    const delta = add(mul(x, radius * Math.cos(a)), mul(y, radius * Math.sin(a)));
    points.push(add(start, delta), add(end, mul(delta, tipRadius / radius)));
    const p = i * 2, q = (p + 2) % 20;
    index.push(p, q, p + 1, q, q + 1, p + 1, 0, q, p, 1, p + 1, q + 1);
  }
  return { points, index, color };
}

// The JPEG fallback has tool poses but no URDF. Use the same local axes for
// the wrist camera and the two fingers so they stay in frame during a turn.
function wristFrame(arm) {
  const forward = unit(arm.approach);
  const vertical = Math.abs(forward[2]) > 0.8 ? [1, 0, 0] : [0, 0, 1];
  const right = unit(cross(forward, vertical));
  const up = cross(right, forward);
  const point = (x, y, z) => add(arm.pos, add(mul(right, x), add(mul(up, y), mul(forward, z))));
  const gap = Math.max(0, arm.gripper ?? 0.5) * 74;
  return {
    view: { eye: point(0, 65, -95), target: point(11, 5, 0), up, width: 384, height: 288, fovY: wristFovY },
    hand: [
      link(point(0, 0, -94), point(0, 0, -54), 19, 0x464846),
      link(point(-16, 0, -57), point(-9, 0, 1), 10, 0xf8f5eb, 5),
      link(point(17, 0, -57), point(9 + gap, 0, 1), 10, 0xf8f5eb, 5),
    ],
  };
}

function parts(scene, world, arms) {
  if (!cache.has(scene)) cache.set(scene, {
    fixed: furniture(scene, 3),
    sponge: supplyParts(scene, "sponge", 2),
    wipe: supplyParts(scene, "wipe", 2),
  });
  const models = cache.get(scene);
  const result = [...models.fixed];
  for (const obj of world.objects) {
    const { position, pitch, yaw } = supplyPose(scene, obj, arms, world.objects);
    const c = Math.cos(pitch), s = Math.sin(pitch);
    for (const part of models[obj.kind]) {
      const points = part.points.map(([x, y, z]) => add(position, yaw ? [-y, x, z] : [x * c - z * s, y, x * s + z * c]));
      result.push({ ...part, points, load: part.name === "scrub" ? 0 : supplyTint(obj) });
    }
  }
  for (const [name, arm] of Object.entries(arms)) {
    const base = scene.bases[name];
    const wrist = add(arm.pos, mul(arm.approach, -70));
    const shoulder = [base[0], base[1], 100];
    const elbow = [(shoulder[0] + wrist[0]) / 2 - 30, (shoulder[1] + wrist[1]) / 2, Math.max(100, wrist[2]) + 90];
    const links = [link(base, shoulder, 22, 0x37393c), link(shoulder, elbow, 15, 0xf8f5eb),
      link(elbow, wrist, 14, 0xf8f5eb)];
    for (const part of links) result.push({ ...part, arm: name });
  }
  return result;
}

function camera({ eye, target, up, width, height, fovY }) {
  const forward = unit(sub(target, eye));
  const right = unit(cross(forward, up));
  const trueUp = cross(right, forward);
  const focal = height / 2 / Math.tan(fovY * Math.PI / 360);
  return {
    width, height,
    project(point) {
      const rel = sub(point, eye);
      const depth = dot(rel, forward);
      if (depth < 12) return null;
      return [width / 2 + (dot(rel, right) * focal) / depth, height / 2 - (dot(rel, trueUp) * focal) / depth, depth];
    },
  };
}

// Interpolate reciprocal depth to keep the tray floors, rims and carried pads
// correctly occluded even when a wrist camera looks inside a box.
function triangle(pixels, depth, a, b, c, color, W, H) {
  const area = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
  if (Math.abs(area) < 0.01) return;
  const x0 = Math.max(0, Math.ceil(Math.min(a[0], b[0], c[0])));
  const x1 = Math.min(W - 1, Math.floor(Math.max(a[0], b[0], c[0])));
  const y0 = Math.max(0, Math.ceil(Math.min(a[1], b[1], c[1])));
  const y1 = Math.min(H - 1, Math.floor(Math.max(a[1], b[1], c[1])));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / area;
      const v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / area;
      const w = 1 - u - v;
      if (u < -1e-6 || v < -1e-6 || w < -1e-6) continue;
      const d = u / a[2] + v / b[2] + w / c[2];
      const i = y * W + x;
      if (d <= depth[i]) continue;
      depth[i] = d;
      pixels[i * 4] = color[0];
      pixels[i * 4 + 1] = color[1];
      pixels[i * 4 + 2] = color[2];
    }
  }
}

function draw(models, cam, model, soil, skipArm) {
  const { width: W, height: H } = cam;
  const pixels = new Uint8ClampedArray(W * H * 4);
  const depth = new Float32Array(W * H);
  const light = unit([-0.55, 0.52, 1]);
  for (let i = 0; i < W * H; i++) {
    pixels[i * 4] = 232;
    pixels[i * 4 + 1] = 228;
    pixels[i * 4 + 2] = 219;
    pixels[i * 4 + 3] = 255;
  }
  for (const part of models) {
    if (skipArm && part.arm === skipArm) continue;
    const { points, index } = part;
    const projected = points.map(cam.project);
    const base = rgb(part.color);
    for (let i = 0; i < index.length; i += 3) {
      const a = index[i], b = index[i + 1], c = index[i + 2];
      if (!projected[a] || !projected[b] || !projected[c]) continue;
      const normal = unit(cross(sub(points[b], points[a]), sub(points[c], points[a])));
      const shade = part.name === "tissue" ? 0.94 + 0.08 * dot(normal, light) : 0.73 + 0.34 * dot(normal, light);
      const load = part.name === "cast" ? stainAt(model, mul(add(add(points[a], points[b]), points[c]), 1 / 3), soil) : part.load ?? 0;
      const color = base.map((v, j) => (v + (soilColor[j] - v) * load) * shade);
      triangle(pixels, depth, projected[a], projected[b], projected[c], color, W, H);
    }
  }
  return jpeg.encode({ data: Buffer.from(pixels.buffer), width: W, height: H }, 80).data.toString("base64");
}

/**
 * @param arms  { left: { pos, approach }, right: { pos, approach } } in millimetres
 * @returns {{ mid: string, left: string, right: string }} base64 JPEG
 */
export function renderCameras(scene, world, arms) {
  const out = {};
  const models = parts(scene, world, arms);
  const wrists = { left: wristFrame(arms.left), right: wristFrame(arms.right) };
  models.push(...wrists.left.hand, ...wrists.right.hand);
  out.mid = draw(models, camera(overviewCamera(scene.model)), scene.model, world.soil);
  for (const name of ["left", "right"]) {
    out[name] = draw(models, camera(wrists[name].view), scene.model, world.soil, name);
  }
  return out;
}
