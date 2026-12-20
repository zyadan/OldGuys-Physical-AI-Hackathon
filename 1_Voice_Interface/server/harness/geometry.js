// Where the cleft is and how a pad reaches it. Everything that depends on how the model is posed reads it
// from here: the prompt, the wipe shorthand, the retreat after a stop, the stand-in and the drawings.
//
// In both poses the cleft is a straight groove that runs left to right, along Y.
//   "side"   the person lies on their side. The groove is horizontal, on the vertical face that points back
//            toward the arms (-X). The pad comes in along +X (approach "forward") and the depth of contact
//            is an X coordinate.
//   "prone"  the person lies face down. The groove is on top, facing up. The pad comes down along -Z
//            (approach "down") and the depth of contact is a Z coordinate.

export function cleftGeometry(scene) {
  const m = scene.model;
  const prone = m.pose === "prone";
  const startY = m.cleftStartY;
  const endY = m.cleftEndY;
  const midY = (startY + endY) / 2;
  const [sizeX, sizeY, sizeZ] = m.size;
  const box = prone
    ? { min: [m.cleftX - sizeX / 2, midY - sizeY / 2, 0], max: [m.cleftX + sizeX / 2, midY + sizeY / 2, m.cleftZ] }
    : { min: [m.cleftX, midY - sizeY / 2, 0], max: [m.cleftX + sizeX, midY + sizeY / 2, sizeZ] };

  const g = {
    pose: prone ? "prone" : "side",
    prone,
    /** Unit vector the pad travels along to reach the surface. */
    n: prone ? [0, 0, -1] : [1, 0, 0],
    /** Name of the coordinate that measures depth of contact. */
    axis: prone ? "Z" : "X",
    /** Name of the coordinate that stays fixed along the groove, and its value. */
    lineAxis: prone ? "X" : "Z",
    line: prone ? m.cleftX : m.cleftZ,
    /** The surface, as a value of the depth coordinate. */
    surface: prone ? m.cleftZ : m.cleftX,
    orientation: prone ? { approach: "down", jaw_yaw_degrees: 180 } : { approach: "forward", jaw_yaw_degrees: 0 },
    startY,
    endY,
    midY,
    box,
    /** Depth coordinate of the tool point at which a pad of this reach just touches. */
    contact: (reach) => (prone ? m.cleftZ + reach : m.cleftX - reach),
    /** A depth coordinate `mm` further from the surface (negative: closer). */
    away: (coord, mm) => (prone ? coord + mm : coord - mm),
    /** Tool position for a depth coordinate and a place along the groove. */
    point: (coord, y) => (prone ? [m.cleftX, y, coord] : [coord, y, m.cleftZ]),
    /** Depth coordinate of a tool position. */
    coordOf: (pos) => (prone ? pos[2] : pos[0]),
    /** How far a pad of this reach is pushed past the surface; negative while it is still in the air. */
    penetration: (pos, reach) => (prone ? m.cleftZ - (pos[2] - reach) : pos[0] + reach - m.cleftX),
    /** Is this position in front of (side) or above (prone) the model, so that moving along n would meet it? */
    facing: (pos) => (prone ? pos[0] >= box.min[0] && pos[0] <= box.max[0] && pos[1] >= box.min[1] && pos[1] <= box.max[1] : pos[1] >= box.min[1] && pos[1] <= box.max[1] && pos[2] <= box.max[2]),
    /** Is this position on the groove line, within a pad's width? */
    onGroove: (pos) => Math.abs((prone ? pos[0] : pos[2]) - (prone ? m.cleftX : m.cleftZ)) <= 18 && pos[1] >= Math.min(startY, endY) - 8 && pos[1] <= Math.max(startY, endY) + 8,
    /** A position moved `mm` straight back from the surface. */
    retreat: (pos, mm) => (prone ? [pos[0], pos[1], pos[2] + mm] : [pos[0] - mm, pos[1], pos[2]]),
  };
  /** Where the pad waits before touching: 60 mm clear of the surface, over the middle of the groove. */
  g.hover = (reach) => g.point(g.away(g.contact(reach), 60), midY);
  return g;
}

/** Centres of the fresh wipes in the supply area, in the order they are taken: a row running forward. */
export function wipePositions(scene) {
  const w = scene.wipes;
  return Array.from({ length: w.count }, (_, i) => [w.supply[0] + i * w.spacing, w.supply[1], w.top]);
}

/** Where the fresh sponge lies in the supply area: the tool point for picking it up from above. */
export function spongeSupply(scene) {
  return [scene.sponge.supply[0], scene.sponge.supply[1], scene.sponge.size[2]];
}

// What the tray and the waste box are called. The colour comes from the scene file, so a different box is
// one edit there.
const COLOUR_ZH = { orange: "橙", blue: "蓝", black: "黑", red: "红", green: "绿", yellow: "黄", white: "白", grey: "灰", gray: "灰" };
export function boxNames(scene) {
  const tray = scene.tray.color;
  const waste = scene.wasteBox.color;
  return { tray, waste, trayZh: `${COLOUR_ZH[tray] ?? tray}框`, wasteZh: `${COLOUR_ZH[waste] ?? waste}框` };
}
