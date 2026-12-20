// Visual geometry in station millimetres, shared by WebGL and the stand-in's JPEG cameras.
// The photo-based contours never enter the robot's contact or motion calculations.
const TAU = 2 * Math.PI;
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
// Estimated optics for the 4:3 wrist previews, with space for the moving jaw.
export const wristFovY = 70;
const paint = { orange: 0xff7908, blue: 0x233d92, stand: 0x237862, foot: 0x73ac92, cast: 0xf2c6a3, foam: 0xffda45, scrub: 0x245641, tissue: 0xffffff };

// Load affects the simulated transfer of soil. The visible folds of a wipe stay white.
export function supplyTint(object) {
  return object.kind === "sponge" ? object.load ?? 0 : 0;
}

// Successive closed rings. Each point is shared by its neighbours so WebGL can smooth the normals.
function loft(name, color, rings) {
  const n = rings[0].length;
  const index = [];
  for (let row = 1; row < rings.length; ++row) {
    for (let i = 0; i < n; ++i) {
      const a = (row - 1) * n + i;
      const b = (row - 1) * n + (i + 1) % n;
      index.push(a, b, a + n, b, b + n, a + n);
    }
  }
  return { name, color, points: rings.flat(), index };
}

function rectangle(sx, sy, r, z, steps) {
  return range(4, (i) => range(steps + 1, (j) => {
    const a = (i + j / steps) * Math.PI / 2;
    return [(i === 0 || i === 3 ? 1 : -1) * (sx / 2 - r) + r * Math.cos(a),
      (i < 2 ? 1 : -1) * (sy / 2 - r) + r * Math.sin(a), z];
  })).flat();
}

function tray(box, detail) {
  const [sx, sy] = box.size;
  const h = box.height;
  // Foot, tapered outside, rolled lip, inside wall, then the floor. No top face.
  const levels = [[5, 0], [4, 1.5], [4, 7], [2, 7.5], [1, 9], [0, h - 1], [0.5, h], [2, h], [2.5, h - 1], [3.5, 5], [5, 3], [7, 3]];
  const rings = levels.map(([inset, z]) => rectangle(sx - inset * 2, sy - inset * 2, Math.max(3, 6 - inset), z, detail)
    .map(([x, y]) => [x + box.center[0], y + box.center[1], z]));
  rings.push(rings[0].map(() => [...box.center, 3]));
  return loft(box.color, paint[box.color] ?? 0x89949c, rings);
}

export function standLayout(m) {
  const prone = m.pose === "prone";
  const x = m.cleftX + (prone ? 0 : m.size[0] * 0.53);
  return { x, y: (m.cleftStartY + m.cleftEndY) / 2, r: m.size[1] * 0.455, height: prone ? 12 : m.cleftZ * 0.42 };
}

function stand(m, detail) {
  const { x, y, r, height } = standLayout(m);
  const parts = [];
  function lathe(profile, dx = 0, dy = 0, foot = false) {
    const rings = profile.map(([radius, z]) => range(detail * (foot ? 4 : 12), (i) => {
      const a = TAU * i / (detail * (foot ? 4 : 12));
      return [x + dx + radius * Math.cos(a), y + dy + radius * Math.sin(a), z];
    }));
    parts.push(loft(foot ? "foot" : "stand", foot ? paint.foot : paint.stand, rings));
  }
  lathe([[r, 0], [r, 4], [r - 1, 5], [r - 6, 5], [r - 7, 4], [r - 7, 0], [r, 0]]);
  lathe([[23, 0], [23, 5], [16, 11], [12, height - 6], [21, height - 3], [21, height], [0, height]]);
  for (let i = 0; i < 6; i++) {
    const a = i * TAU / 6;
    const c = Math.cos(a), s = Math.sin(a);
    const rings = [[10, height - 3], [18, height * 0.5], [28, 9], [36, 5], [r - 3, 5]].map(([d, h]) =>
      [[-3, 0], [3, 0], [3, h], [-3, h]].map(([w, z]) => [x + d * c - w * s, y + d * s + w * c, z]));
    parts.push(loft("rib", paint.stand, rings));
    lathe([[12, 0], [12, 5], [10, 6], [9, 7], [0, 7]], (r - 13) * c, (r - 13) * s, true);
  }
  return parts;
}

// Cross sections of the printed practice fixture. Depth runs into the cast, along
// +X for the standing fixture or -Z for the face-down setup. The seam follows Y.
function fixture(m, detail) {
  const prone = m.pose === "prone";
  const { y, height } = standLayout(m);
  const [sx, width, sz] = m.size;
  const depth = prone ? m.cleftZ - height : sx;
  const top = prone ? sx / 2 : sz - m.cleftZ;
  const bottom = prone ? sx / 2 : m.cleftZ - height + 3;
  // (inward depth, height above/below the seam) control points of the outer edge.
  const curves = [
    [[0.12, 0], [0.025, 0.035], [0, 0.24], [0, 0.4]],
    [[0, 0.4], [0, 0.73], [0.26, 1], [0.67, 1]],
    [[0.67, 1], [0.80, 1], [0.92, 0.96], [1, 0.95]],
  ];
  const profile = curves.flatMap((points) => range(detail * 2, (i) => {
    const t = i / (detail * 2), u = 1 - t;
    const weights = [u ** 3, 3 * u * u * t, 3 * u * t * t, t ** 3];
    return [0, 1].map((axis) => points.reduce((sum, p, j) => sum + weights[j] * p[axis], 0));
  }));
  profile.push([1, 0.95], [1, 0.92]);
  profile.push(...profile.slice(1).reverse().map(([d, v]) => [d, -v]));
  const rings = range(detail * 8 + 1, (i) => {
    const t = i / (detail * 4) - 1;
    const edge = Math.abs(t) ** 3;
    return profile.map(([d, v]) => {
      const inward = depth * (d + (1 - d) * 0.27 * edge);
      const rise = v > 0 ? v * top * (0.91 + 0.09 * t * t) : v * bottom * (1 - 0.18 * edge);
      const along = y + t * width / 2;
      return prone ? [m.cleftX + rise, along, m.cleftZ - inward] : [m.cleftX + inward, along, m.cleftZ + rise];
    });
  });
  function cap(ring, k) {
    // Flat cut ends with a narrow bevel.
    return ring.map((p) => {
      const centre = prone ? [m.cleftX, p[1], m.cleftZ - depth * 0.55] : [m.cleftX + depth * 0.55, p[1], m.cleftZ];
      return p.map((v, i) => centre[i] + k * (v - centre[i]));
    });
  }
  return loft("cast", paint.cast, [cap(rings[0], 0), cap(rings[0], 0.97), ...rings, cap(rings.at(-1), 0.97), cap(rings.at(-1), 0)]);
}

export function furniture(scene, detail = 6) {
  return [tray(scene.tray, detail), tray(scene.wasteBox, detail), ...stand(scene.model, detail), fixture(scene.model, detail)];
}

// Amount of residue at a point on the curved print. Indices follow the wiping direction.
export function stainAt(m, [x, y, z], soil) {
  if (!soil?.length) return 0;
  const t = (y - m.cleftStartY) / (m.cleftEndY - m.cleftStartY);
  const i = Math.floor(t * soil.length);
  const across = Math.abs(m.pose === "prone" ? x - m.cleftX : z - m.cleftZ);
  const depth = m.pose === "prone" ? m.cleftZ - z : x - m.cleftX;
  const amount = soil[i] ?? 0;
  const edge = Math.max(0, Math.min(1, t * 7, (1 - t) * 7));
  const width = 3 + amount * (5 + 1.8 * Math.sin(23 * t) + 1.3 * Math.cos(13 * t));
  return depth < 22 ? 0.72 * amount * edge * Math.max(0, 1 - (across / width) ** 2) : 0;
}

// Dimensions of the photographed props. The wipe is gripped partway up its folds.
// Keep the measured tool reach and pickup heights in scene separate from visual bounds.
export function supplySize(scene, kind) {
  if (kind === "sponge") {
    const [length, width, height] = scene.sponge.size;
    return [length, Math.min(width, 34), Math.min(height, 24)];
  }
  const [x, y] = scene.wipes.size;
  return [Math.min(x, 32), Math.min(y, 30), scene.wipes.top * 2.2];
}

export function supplyParts(scene, kind, detail = 6) {
  if (kind === "sponge") {
    const [sx, sy, sz] = supplySize(scene, kind);
    const layer = (name, z0, z1) => {
      const rings = [[1.8, z0], [0.3, z0 + 0.6], [0, z0 + 1.7], [0, z1 - 1.7], [0.3, z1 - 0.6], [1.8, z1]]
        .map(([d, z]) => rectangle(sx - d * 2, sy - d * 2, 4, z, detail));
      rings.unshift(rings[0].map(() => [0, 0, z0]));
      rings.push(rings[0].map(() => [0, 0, z1]));
      return loft(name, paint[name], rings);
    };
    return [layer("foam", 0, sz * 0.76), layer("scrub", sz * 0.76, sz)];
  }
  const [sx, sy, top] = supplySize(scene, kind);
  const rings = range(detail * 2 + 1, (j) => {
    const v = j / (detail * 2);
    return range(detail * 8, (i) => {
      const a = TAU * i / (detail * 8);
      const r = (0.47 - 0.12 * v - 0.10 * Math.sin(Math.PI * v)) * (1 + 0.16 * Math.cos(5 * a + 3 * v) + 0.09 * Math.sin(8 * a - 6 * v));
      return [sx * (r * Math.cos(a) + 0.14 * v * v), sy * r * Math.sin(a), top * v * (1 + v * (0.13 * Math.sin(2 * a) + 0.06 * Math.cos(5 * a)))];
    });
  });
  rings.push(rings[0].map(() => [0, 0, top * 0.72]));
  return [loft("tissue", paint.tissue, rings)];
}

// Local -Z is the working face (yellow foam). Positive pitch swings it towards +X.
export function supplyPose(scene, object, arms, objects) {
  const sponge = object.kind === "sponge";
  const [x, y, z] = object.pos;
  if (object.heldBy) {
    const [ax, , az] = arms?.[object.heldBy]?.approach ?? [0, 0, -1];
    const pitch = Math.atan2(ax, -az);
    const reach = sponge ? scene.sponge.reach : scene.wipes.reach;
    // Keep the pad on the table when the jaws first close around it.
    const d = Math.min(reach, z / Math.max(0.01, -az));
    return { position: [x + Math.sin(pitch) * d, y, z - Math.cos(pitch) * d], pitch };
  }
  const stacked = !sponge && object.in === "wasteBox" && objects.some((o) => o.kind === "sponge" && o.in === object.in);
  // Rest the short edge along X so the sponge clears the adjacent folded wipe.
  const yaw = sponge && object.in === "supply" ? Math.PI / 2 : 0;
  return { yaw, position: [x, y, (object.in === "tray" || object.in === "wasteBox" ? 3 : 0) + (stacked ? supplySize(scene, "sponge")[2] : 0)], pitch: 0 };
}

// The workstation opens the D405 colour stream at 640 x 480. Approximate a centred
// 4:3 crop with the nominal vertical field of view. These are display parameters,
// never a measured camera transform. Both renderers use the same fixed optical axis.
export function overviewCamera(model) {
  const target = [model.cleftX, (model.cleftStartY + model.cleftEndY) / 2, model.cleftZ];
  const offset = model.pose === "prone" ? [-75, 50, 238] : [-183, -110, 168];
  return {
    eye: target.map((v, i) => v + offset[i]), target, up: [0, 0, 1],
    width: 640, height: 480, fovY: 58,
  };
}
