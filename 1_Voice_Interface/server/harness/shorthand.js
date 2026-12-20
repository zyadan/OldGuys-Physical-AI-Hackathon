// Shorthand for the one motion that is always the same shape: a wiping stroke.
// The planner writes a few numbers; this file writes the RUA job. What reaches RUA is an ordinary run_job,
// the same one the planner would otherwise spell out move by move (about 350 output tokens, 3.5 s of writing).
//
// The cleft runs left to right, along Y. A stroke is: through free air to the start of the stroke 40 mm clear
// of the surface, straight in to the contact depth, along Y in short straight moves, straight back out.
// "In" is +X when the model lies on its side and -Z (down) when it lies face down; see geometry.js.
import { cleftGeometry } from "./geometry.js";

const RETREAT_MM = 40; // how far the pad is pulled straight back from the surface between strokes
const MAX_SEGMENT_MM = 50; // moves along the cleft are no longer than this, which keeps the path straight
const FREE_AIR_SPEED = 20; // degrees per second; this close to the model nothing moves fast

/** The name of the depth field for this pose: contact_x (side-lying) or contact_z (face down). */
export const contactField = (scene) => (scene.model.pose === "prone" ? "contact_z" : "contact_x");

/**
 * @param scene    the workstation layout
 * @param wipe     { contact_x | contact_z, from_y, to_y, strokes?, round_trips?, speed? } from the planner, millimetres.
 *                 round_trips: go from_y -> to_y -> from_y that many times with the pad staying on the surface,
 *                 then pull back; strokes is ignored when it is given.
 * @param pressure "gentle" | "normal", used when the planner gave no speed
 * @returns {{ job } | { error: string }}
 */
export function expandWipe(scene, wipe, pressure = "normal") {
  const g = cleftGeometry(scene);
  const field = contactField(scene);
  const depth = Number(wipe?.[field]);
  const from = Number(wipe?.from_y);
  const to = Number(wipe?.to_y);
  if (![depth, from, to].every(Number.isFinite)) return { error: `wipe needs the numbers ${field}, from_y and to_y` };
  if (Math.abs(to - from) < 5) return { error: "from_y and to_y are the same place; a stroke needs a length" };
  const lo = Math.min(g.startY, g.endY) - 30;
  const hi = Math.max(g.startY, g.endY) + 30;
  if (Math.min(from, to) < lo || Math.max(from, to) > hi) return { error: `from_y and to_y must lie along the cleft, between ${lo} and ${hi}` };
  if (g.penetration(g.point(depth, from), 0) > 20) {
    return { error: `${field} ${depth} is inside the model (its surface is at ${g.axis} = ${g.surface}); it is the tool-point ${g.axis} at which the pad touches` };
  }
  const strokes = Math.min(3, Math.max(1, Math.round(Number(wipe.strokes) || 1)));
  const speed = Math.min(45, Math.max(5, Number(wipe.speed) || (pressure === "gentle" ? 12 : 20)));
  const move = (coord, y, dps) => ({ arms: { right: { goal: { position_mm: g.point(coord, y).map(Math.round), orientation: g.orientation }, max_joint_speed_degrees_per_second: dps } } });

  const clear = g.away(depth, RETREAT_MM);
  const segments = Math.max(1, Math.ceil(Math.abs(to - from) / MAX_SEGMENT_MM));
  const steps = [];
  const trips = Math.min(3, Math.max(0, Math.round(Number(wipe.round_trips) || 0)));
  if (trips > 0) {
    steps.push(move(clear, from, FREE_AIR_SPEED)); // through free air to the start end
    steps.push(move(depth, from, speed)); // in, to the contact depth
    for (let trip = 0; trip < trips; trip += 1) {
      for (let i = 1; i <= segments; i += 1) steps.push(move(depth, from + ((to - from) * i) / segments, speed)); // out along the cleft
      for (let i = segments - 1; i >= 0; i -= 1) steps.push(move(depth, from + ((to - from) * i) / segments, speed)); // and back, still touching
    }
    steps.push(move(clear, from, FREE_AIR_SPEED)); // straight back off the surface
    return {
      job: {
        purpose: `${trips} back-and-forth ${trips === 1 ? "pass" : "passes"} at contact ${g.axis} ${Math.round(depth)}, Y ${Math.round(from)} to ${Math.round(to)} and back, ${speed} deg/s, pad on the surface throughout, ending ${RETREAT_MM} mm clear of it`,
        steps,
      },
    };
  }
  for (let stroke = 0; stroke < strokes; stroke += 1) {
    steps.push(move(clear, from, FREE_AIR_SPEED)); // through free air to the start of the stroke
    steps.push(move(depth, from, speed)); // in, to the contact depth
    for (let i = 1; i <= segments; i += 1) steps.push(move(depth, from + ((to - from) * i) / segments, speed)); // along the cleft
    steps.push(move(clear, to, FREE_AIR_SPEED)); // straight back off the surface
  }
  return {
    job: {
      purpose: `${strokes === 1 ? "One wiping stroke" : `${strokes} wiping strokes`} at contact ${g.axis} ${Math.round(depth)}, Y ${Math.round(from)} to ${Math.round(to)}, ${speed} deg/s, ending ${RETREAT_MM} mm clear of the surface`,
      steps,
    },
  };
}

/** The tool field the planner fills in. */
export function wipeSchema(scene) {
  const g = cleftGeometry(scene);
  return {
    type: "object",
    additionalProperties: false,
    required: [contactField(scene), "from_y", "to_y"],
    description: "Used when action is wipe: one or more straight strokes along the cleft. The harness writes the RUA job.",
    properties: {
      [contactField(scene)]: { type: "number", description: `Tool-point ${g.axis} in mm at which the pad touches the surface.` },
      from_y: { type: "number", description: "Y in mm where the stroke starts." },
      to_y: { type: "number", description: "Y in mm where the stroke ends." },
      strokes: { type: "integer", minimum: 1, maximum: 3, description: "How many identical strokes. Default 1." },
      round_trips: { type: "integer", minimum: 1, maximum: 3, description: "Instead of strokes: wipe from from_y to to_y and back to from_y this many times without lifting off, then pull back." },
      speed: { type: "number", description: "Joint speed in degrees per second while touching. Default 20, or 12 with gentle pressure." },
    },
  };
}
