// Stand-in for a RUA server when none can be reached (RUA's server does not run on Windows).
// The model still gets RUA's real tool definitions from the SDK, and what it sends back is executed here with
// RUA's semantics: steps in order, pose goals in millimetres, a refusal or a limited move ends the job, a jaw
// that stops on an object is reported as stopped short. Motion takes as long as the requested joint speed
// implies. What this cannot reproduce is RUA's inverse kinematics and collision checks: reach is a simple
// distance test. Use ROBOT=rua against a real RUA server (MuJoCo or hardware) for those.
import { OPEN } from "./gripper.js";
import { EventEmitter } from "node:events";
import { createRobotToolCatalog } from "hebbian-rua";
import { renderCameras } from "./render.js";

const ARMS = ["left", "right"];
const SHOULDER_Z = 100; // mm above the base
const REACH = { min: 90, max: 400 }; // mm from the shoulder; a rough shell for an SO-101
const LEVER_MM = 300; // converts joint speed to tool speed: 30 deg/s is about 157 mm/s
const DEFAULT_SPEED_DPS = 143; // RUA's profile default, 2.5 rad/s
const CLEARANCE_MM = 110; // the two grippers may not come closer than this
const TICK_MS = 66;
const round1 = (value) => Math.round(value * 10) / 10;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** RUA's own model-facing tool definitions for two named arms, with $ref pointers resolved in place. */
export function ruaToolSpecs() {
  const catalog = createRobotToolCatalog({ tools: ["run_job", "preview_pose"], jobActions: ["pose", "gripper"], jobScope: { kind: "named", arms: ARMS } });
  const inline = (schema) => {
    const defs = schema.$defs ?? {};
    const walk = (node) => {
      if (Array.isArray(node)) return node.map(walk);
      if (!node || typeof node !== "object") return node;
      if (typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/")) return walk(defs[node.$ref.slice(8)]);
      return Object.fromEntries(Object.entries(node).filter(([key]) => key !== "$defs").map(([key, value]) => [key, walk(value)]));
    };
    const result = walk(schema);
    const arms = result.properties?.steps?.items?.properties?.arms?.properties;
    for (const arm of Object.values(arms ?? {})) {
      const props = arm.properties;
      for (const fields of [props, props.waypoints?.items?.properties]) {
        if (fields?.gripper_opening) fields.gripper_opening.maximum = OPEN;
      }
    }
    return result;
  };
  return Object.fromEntries(catalog.tools.map((tool) => [tool.name, { description: tool.description, parameters: inline(tool.parameters) }]));
}

function approachVector(orientation, previous) {
  const approach = orientation?.approach;
  if (approach === "down") return [0, 0, -1];
  if (approach === "forward") return [1, 0, 0];
  if (Array.isArray(approach) && approach.length === 3) {
    const n = Math.hypot(...approach) || 1;
    return approach.map((value) => value / n);
  }
  return previous;
}

function abortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class StandInRobot extends EventEmitter {
  constructor({ scene, world, speed = 1 }) {
    super();
    this.kind = "standin";
    this.scene = scene;
    this.world = world;
    this.speed = speed > 0 ? speed : 1; // time compression for tests only
    this.specs = ruaToolSpecs();
    this.latestFrames = {};
    this.pressure = "normal";
    this.controller = null;
    this.reset();
  }

  reset() {
    this.controller?.abort();
    const s = this.scene;
    this.arms = {
      left: { pos: [...s.park.left], gripper: OPEN, approach: [0, 0, -1], moving: false, revision: 1 },
      right: { pos: [...s.park.right], gripper: OPEN, approach: [0, 0, -1], moving: false, revision: 1 },
    };
    this.#publish();
    this.latestFrames = renderCameras(this.scene, this.world, this.arms);
    this.emit("frames", this.latestFrames);
  }

  toolSpecs() {
    return this.specs;
  }

  setFrames() {
    /* the stand-in draws its own pictures; a webcam picture of the desk would only mislead the planner */
  }

  frames() {
    return this.latestFrames;
  }

  armsView() {
    return Object.fromEntries(
      ARMS.map((name) => {
        const arm = this.arms[name];
        return [name, { pos: arm.pos.map(round1), gripper: Math.round(arm.gripper * 100) / 100, approach: arm.approach, moving: arm.moving, holding: this.world.held(name)?.id ?? null }];
      }),
    );
  }

  #publish() {
    this.world.onArms(this.arms, this.pressure);
    this.emit("arms", this.armsView());
  }

  /** What RUA would report about the arms. Object positions are deliberately absent: a real robot does not know them. */
  async observe() {
    const state = {
      arms: ARMS.map((name) => {
        const arm = this.arms[name];
        return {
          arm: name,
          mode: arm.moving ? "moving" : "holding",
          tool: { position_mm: arm.pos.map(round1), approach: arm.approach.map((v) => Math.round(v * 100) / 100) },
          gripper_opening: Math.round(arm.gripper * 100) / 100,
        };
      }),
    };
    // No cameras here, so the pictures are drawn from the simulated scene. They are sent to the model as images,
    // exactly as real frames would be.
    this.latestFrames = renderCameras(this.scene, this.world, this.arms);
    this.emit("frames", this.latestFrames);
    return {
      text: JSON.stringify(state),
      images: this.latestFrames,
      note: this.scene.wipeOnly
        ? "Simulated cameras show a white wet wipe, an orange handover tray, a blue waste box and a pale model. The brown material represents soil."
        : "The simulated cameras show the gripper fingers, yellow sponge, white wet wipe, open tray, waste box and pale model. Brown marks on the model represent peanut butter. Judge the result from the model surface. The wipe stays white even after use.",
      revisions: Object.fromEntries(ARMS.map((name) => [name, this.arms[name].revision])),
    };
  }

  #reachProblem(name, target) {
    const base = this.scene.bases[name];
    const d = dist(target, [base[0], base[1], SHOULDER_Z]);
    if (d > REACH.max || d < REACH.min) return `Pose is outside the reachable workspace: ${Math.round(d)} mm from the ${name} shoulder, reachable is about ${REACH.min} to ${REACH.max} mm`;
    return null;
  }

  async previewPose(args) {
    const name = ARMS.includes(args?.arm) ? args.arm : "right";
    const results = (args?.poses ?? []).map(({ pose }) => {
      const problem = Array.isArray(pose?.position_mm) ? this.#reachProblem(name, pose.position_mm) : "position_mm is required";
      return problem ? { within_tolerance: false, reason: problem } : { within_tolerance: true, projected_position_mm: pose.position_mm };
    });
    return { ok: true, text: JSON.stringify({ arm: name, results }) };
  }

  /** Execute RUA run_job arguments. Resolves with a model-facing result in RUA's concise shape. */
  async runJob(args) {
    const startedAt = performance.now();
    const steps = Array.isArray(args?.steps) ? args.steps : [];
    const recorded = [];
    const finish = (phase, extra = {}) => {
      for (const arm of Object.values(this.arms)) arm.moving = false;
      this.controller = null;
      this.#publish();
      const body = { phase, requested_step_count: steps.length, recorded_step_count: recorded.length, arms: ARMS, steps: recorded };
      return { ok: phase.state === "completed", text: JSON.stringify(body), ms: Math.round(performance.now() - startedAt), ...extra };
    };
    if (!steps.length || typeof args?.purpose !== "string" || !args.purpose.trim()) {
      return finish({ state: "stopped", failure: { stage: "preparation", step: 0, reason: "malformed", detail: "A job needs a purpose and at least one step" } });
    }
    this.controller = new AbortController();
    const { signal } = this.controller;

    for (let index = 0; index < steps.length; index += 1) {
      const actions = Object.entries(steps[index]?.arms ?? {});
      const fail = (arm, reason, detail, stage = "preparation") => finish({ state: "stopped", failure: { stage, step: index, arm, reason, detail } });
      if (!actions.length) return fail(null, "malformed", "A step needs at least one arm");
      // Prepare the whole step first; a refused step leaves the arms where earlier steps put them.
      const plans = [];
      for (const [name, action] of actions) {
        const arm = this.arms[name];
        if (!arm) return fail(name, "malformed", `Arm ${name} is not available in this job`);
        if (action?.goal) {
          const points = [...(action.waypoints ?? []).map((w) => w.at), action.goal];
          if (points.length > 1 && actions.length > 1) return fail(name, "invalid_target", "Waypoints require a single-arm step");
          for (const point of points) {
            if (!Array.isArray(point?.position_mm) || point.position_mm.length !== 3) return fail(name, "malformed", "Each goal needs position_mm [x, y, z] and an orientation");
            const problem = this.#reachProblem(name, point.position_mm);
            if (problem) return fail(name, "unreachable", problem);
          }
          plans.push({ name, arm, points, speed: Math.min(DEFAULT_SPEED_DPS, Math.max(2, Number(action.max_joint_speed_degrees_per_second) || DEFAULT_SPEED_DPS)), gripper: action.gripper_opening });
        } else if (typeof action?.gripper_opening === "number") {
          plans.push({ name, arm, points: [], gripper: action.gripper_opening });
        } else {
          return fail(name, "malformed", "An action needs a goal or a gripper_opening");
        }
      }
      const ends = Object.fromEntries(ARMS.map((name) => [name, plans.find((plan) => plan.name === name)?.points.at(-1)?.position_mm ?? this.arms[name].pos]));
      if (dist(ends.left, ends.right) < CLEARANCE_MM) {
        return fail(plans[0].name, "clearance", `The two grippers would end ${Math.round(dist(ends.left, ends.right))} mm apart; they need about ${CLEARANCE_MM} mm`, "admission");
      }

      const records = await Promise.all(plans.map((plan) => this.#execute(plan, signal)));
      recorded.push(records.map((record, i) => ({ arm: plans[i].name, record })));
      for (const plan of plans) plan.arm.revision += 1;
      if (signal.aborted) return finish({ state: "stopped", failure: { stage: "execution", step: index, detail: "Stopped by request" } }, { interrupted: true, interruptedStep: index });
      const bad = records.find((record) => record.completion.outcome !== "completed" || record.goal_status === "limited");
      if (bad) return finish({ state: "stopped", failure: { stage: "execution", step: index, detail: bad.completion.detail ?? "Motion limited" } });
    }
    return finish({ state: "completed" });
  }

  async #execute(plan, signal) {
    const { name, arm } = plan;
    let outcome = "completed";
    let detail = null;
    let goalStatus;
    for (const point of plan.points) {
      const target = [...point.position_mm];
      arm.approach = approachVector(point.orientation, arm.approach);
      // The table and the model are the two things this stand-in lets an arm run into.
      if (target[2] < 0) {
        target[2] = 0;
        goalStatus = "limited";
        detail = "The surface guard limited the move at the table";
      }
      const blockedBy = this.world.clampToSurface(name, target, arm.approach);
      const from = [...arm.pos];
      const millimetres = dist(from, target);
      const duration = ((millimetres / (((plan.speed * Math.PI) / 180) * LEVER_MM)) * 1000 + 550) / this.speed;
      const startedAt = performance.now();
      arm.moving = true;
      for (;;) {
        const t = Math.min(1, (performance.now() - startedAt) / duration);
        const k = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        arm.pos = from.map((value, i) => value + (target[i] - value) * k);
        this.#publish();
        if (t >= 1) break;
        if (!(await abortable(TICK_MS / this.speed, signal))) {
          arm.moving = false;
          return { label: "move", completion: { outcome: "stopped", detail: "Stopped by request" }, achieved: { position_mm: arm.pos.map(round1) } };
        }
      }
      if (blockedBy > 0) {
        outcome = "stopped_short";
        detail = `Settled ${round1(blockedBy)} mm short of the target: the arm is pressing against something`;
        break;
      }
    }
    arm.moving = false;
    const record = { label: plan.points.length ? "move" : "set_gripper", completion: { outcome, detail }, achieved: { position_mm: arm.pos.map(round1) } };
    if (goalStatus) record.goal_status = goalStatus;

    if (typeof plan.gripper === "number" && outcome === "completed") {
      const target = Math.min(OPEN, Math.max(0, plan.gripper));
      const closing = target < arm.gripper - 0.02;
      let reached = target;
      if (!(await abortable(600 / this.speed, signal))) return { ...record, completion: { outcome: "stopped", detail: "Stopped by request" } };
      if (closing) {
        const object = this.world.held(name) ?? this.world.graspCandidate(name, arm.pos);
        // The stock left jaw has a wider residual gap than the soft right
        // fingers. The folded tissue spans about 15 mm at the pinch point.
        const hold = object?.kind === "wipe" && name === "left" ? Math.min(0.05, object.holdOpening) : object?.holdOpening;
        if (object && target < hold) {
          reached = hold;
          this.world.attach(name, object);
          record.completion.gripper = { kind: "stopped_short", measured_opening: reached, target_opening: target, detail: "holding an object or blocked" };
        }
      }
      arm.gripper = reached;
      if (!closing && target >= OPEN) this.world.release(name, arm.pos);
      record.achieved.gripper_opening = Math.round(reached * 100) / 100;
      this.#publish();
    }
    return record;
  }

  /** RUA stop: halt every arm now and hold. */
  async stop() {
    this.controller?.abort();
    for (const arm of Object.values(this.arms)) arm.revision += 1;
    await new Promise((resolve) => setTimeout(resolve, 120 / this.speed)); // braking time
    this.#publish();
  }

  /** Make the next grasp close on nothing, to exercise recovery. */
  inject() {
    this.world.failNextGrasp = true;
  }
}
