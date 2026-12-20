// What the hardware would do that no software call can tell us: where the sponge and wipes are, what each
// gripper holds, and how much peanut butter is left in the cleft. It is driven only by the arms' tool
// positions and gripper openings, so the same code sits on top of the stand-in or of a real RUA server.
import { existsSync, readFileSync } from "node:fs";
import { cleftGeometry, wipePositions } from "./geometry.js";

// The side-lying pose, in the station frame. Left to right as the operator sees it:
// the supplies (a sponge, then the wet wipes) to the left of the left arm, the left arm, the orange hand-over
// tray between the arms, the right arm, the blue waste box to its right. The model stands further forward,
// between the tray and the waste box. config/scene.json overrides any of it; config/scene_prone.json is the
// face-down pose.
export const DEFAULT_SCENE = {
  // RUA station frame: origin at the base of the right arm (hi); the left arm (ze) is 292 mm to its left.
  // The positions are estimates from the tabletop layout. Measure before trusting them.
  bases: { left: [0, 292, 0], right: [0, 0, 0] },
  park: { left: [150, 292, 140], right: [150, 0, 140] },
  // Home (rest) pose as joints_degrees, read from the real arms folded low over the table. Null: no home pose.
  home: { left: [7.8, -102.4, 90.2, 70.2, -85.9], right: [-3.2, -108.7, 90.2, 55.4, -97.8] },
  tray: { color: "orange", center: [215, 117], size: [150, 100], height: 50 }, // the left arm puts things in, the right arm takes them out
  wasteBox: { color: "blue", center: [195, -135], size: [140, 100], height: 50 }, // the used sponge and every used wipe
  sponge: { size: [90, 60, 30], reach: 45, holdOpening: 0.35, supply: [170, 359] },
  // Fresh wipes lie in a row running forward (along X) from supply, spacing apart, and are taken in that order.
  wipes: { count: 3, supply: [220, 364], spacing: 45, size: [45, 45], top: 20, reach: 20, holdOpening: 0.1 },
  model: { pose: "side", cleftX: 290, cleftZ: 130, cleftStartY: -20, cleftEndY: -110, size: [110, 180, 220] },
  cameras: { left: "left_wrist", mid: "overview", right: "right_wrist" },
  limits: { maxRounds: 4, roughStrokes: 3, fineStrokes: 3 },
};

const notes = (object) => Object.fromEntries(Object.entries(object).filter(([key]) => !key.startsWith("_")));

export function loadScene(file) {
  if (!file || !existsSync(file)) return structuredClone(DEFAULT_SCENE);
  const data = JSON.parse(readFileSync(file, "utf8"));
  const scene = structuredClone(DEFAULT_SCENE);
  for (const [key, value] of Object.entries(notes(data))) {
    scene[key] = value && typeof value === "object" && !Array.isArray(value) ? { ...scene[key], ...notes(value) } : value;
  }
  return scene;
}

const SEGMENTS = 20;
const MAX_COMPRESS = 12; // mm the pad can be pushed into the surface before the arm is blocked
const GRASP_REACH = { sponge: 28, wipe: 14 }; // how far off-centre a closing gripper may be and still take hold
const round1 = (value) => Math.round(value * 10) / 10;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export class World {
  constructor(scene) {
    this.scene = scene;
    this.cleft = cleftGeometry(scene);
    this.failNextGrasp = false;
    this.reset();
  }

  reset() {
    const s = this.scene;
    this.objects = [
      ...s.wipeOnly ? [] : [{ id: "sponge", kind: "sponge", pos: [s.sponge.supply[0], s.sponge.supply[1], s.sponge.size[2]], heldBy: null, in: "supply", load: 0, reach: s.sponge.reach, holdOpening: s.sponge.holdOpening, top: s.sponge.size[2] }],
      ...wipePositions(s).map((pos, i) => ({
        id: `wipe${i + 1}`,
        kind: "wipe",
        pos,
        heldBy: null,
        in: "supply",
        load: 0,
        reach: s.wipes.reach,
        holdOpening: s.wipes.holdOpening,
        top: s.wipes.top,
      })),
    ];
    this.soil = new Array(SEGMENTS).fill(1); // along the groove from its start end to its far end; 1 = as smeared, 0 = nothing visible
    this.lastContactY = null;
    this.strokes = { sponge: 0, wipe: 0 };
    this.wipePasses = 0;
    this.contact = false;
  }

  held(arm) {
    return this.objects.find((object) => object.heldBy === arm) ?? null;
  }

  /** The free object a closing gripper at this position would take hold of, if any. */
  graspCandidate(arm, pos) {
    if (this.held(arm)) return null;
    let best = null;
    for (const object of this.objects) {
      if (object.heldBy) continue;
      const dx = Math.abs(object.pos[0] - pos[0]);
      const dy = Math.abs(object.pos[1] - pos[1]);
      const dz = pos[2] - object.pos[2];
      const tolerance = GRASP_REACH[object.kind];
      if (dx <= Math.max(tolerance, 20) && dy <= tolerance && dz <= 25 && dz >= -40) {
        const distance = Math.hypot(dx, dy);
        if (!best || distance < best.distance) best = { object, distance };
      }
    }
    if (best && this.failNextGrasp) {
      this.failNextGrasp = false;
      return null;
    }
    return best?.object ?? null;
  }

  attach(arm, object) {
    object.heldBy = arm;
    object.in = null;
  }

  release(arm, pos) {
    const object = this.held(arm);
    if (!object) return null;
    object.heldBy = null;
    const inBox = (box) => Math.abs(pos[0] - box.center[0]) <= box.size[0] / 2 && Math.abs(pos[1] - box.center[1]) <= box.size[1] / 2;
    if (inBox(this.scene.tray)) object.in = "tray";
    else if (inBox(this.scene.wasteBox)) object.in = "wasteBox";
    else object.in = "table";
    object.pos = [pos[0], pos[1], object.top];
    return object;
  }

  /** How far the pad reaches beyond the tool point along the approach direction. */
  padReach(arm) {
    return this.held(arm)?.reach ?? 0;
  }

  /**
   * The model is solid. If this target would push the pad (or bare jaws) into it, pull the target back to
   * where the arm would be stopped, and return by how many millimetres. 0 when nothing is in the way.
   */
  clampToSurface(arm, target, approach) {
    const g = this.cleft;
    if (!g.facing(target)) return 0;
    const reach = this.padReach(arm) * Math.max(0, dot(approach, g.n));
    const excess = g.penetration(target, reach) - (reach > 0 ? MAX_COMPRESS : 0);
    if (excess <= 0) return 0;
    const back = g.retreat(target, excess);
    target[0] = back[0];
    target[1] = back[1];
    target[2] = back[2];
    return excess;
  }

  /** Follow the arms: carried objects move with the gripper, and a pad dragged along the cleft removes soil. */
  onArms(arms, pressure = "normal") {
    for (const [arm, state] of Object.entries(arms)) {
      const object = this.held(arm);
      if (object) object.pos = [...state.pos];
    }
    const state = arms.right;
    const pad = this.held("right");
    const g = this.cleft;
    this.contact = false;
    if (!state || !pad) {
      this.lastContactY = null;
      return;
    }
    const along = dot(state.approach ?? [0, 0, 0], g.n);
    const depth = g.penetration(state.pos, pad.reach * Math.max(0, along));
    if (depth < -2 || !g.onGroove(state.pos) || along <= 0.3) {
      if (this.lastContactY !== null) this.strokes[pad.kind] += 1;
      this.lastContactY = null;
      return;
    }
    this.contact = true;
    const y = state.pos[1];
    // Count alternating endpoints only. Lifting and returning after a pause
    // is a new contact, but does not by itself complete another pass.
    if (this.scene.wipeOnly && pad.kind === "wipe") {
      const destination = this.wipePasses % 2 ? g.startY : g.endY;
      if (Math.abs(y - destination) < 0.01) this.wipePasses += 1;
    }
    if (this.lastContactY !== null && y !== this.lastContactY) {
      const lo = Math.min(y, this.lastContactY);
      const hi = Math.max(y, this.lastContactY);
      const base = pad.kind === "sponge" ? 0.6 : 0.82;
      const press = (0.55 + 0.45 * Math.min(1, Math.max(0, depth) / 6)) * (pressure === "gentle" ? 0.85 : 1);
      const fresh = Math.max(0.35, 1 - pad.load);
      for (let i = 0; i < SEGMENTS; i += 1) {
        const centre = g.startY + ((i + 0.5) / SEGMENTS) * (g.endY - g.startY);
        if (centre > lo && centre <= hi) {
          const removed = this.soil[i] * base * press * fresh;
          this.soil[i] -= removed;
          pad.load = Math.min(1, pad.load + removed / (pad.kind === "sponge" ? 30 : 12));
        }
      }
    }
    this.lastContactY = y;
  }

  /** Share of the original smear still visible, 0 to 100. */
  residuePercent() {
    return round1((100 * this.soil.reduce((a, b) => a + b, 0)) / SEGMENTS);
  }

  snapshot() {
    return {
      objects: this.objects.map((object) => ({ id: object.id, kind: object.kind, pos: object.pos.map(round1), heldBy: object.heldBy, in: object.in, load: round1(object.load) })),
      soil: this.soil.map((value) => Math.round(value * 100) / 100),
      residue: this.residuePercent(),
      strokes: { ...this.strokes },
      ...(this.scene.wipeOnly && { wipePasses: this.wipePasses }),
      contact: this.contact,
    };
  }
}
