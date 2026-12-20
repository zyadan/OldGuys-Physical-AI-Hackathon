// The harness on a real Hebbian RUA server (ROBOT=rua): MuJoCo simulation or the SO-101 arms themselves.
// The planner's job goes to RUA through the SDK's own tool runner; RUA compiles it, checks reach and
// collisions, moves the arms, and its result text goes back to the planner.
//
// Arm names. The planner, the prompt, the scene file and the page always say "left" (the helper that brings
// the sponge) and "right" (the arm that wipes). The RUA server may call its arms anything; at the demonstration station
// they are "ze" (left) and "hi" (right). The names are translated here and nowhere else: outgoing jobs get
// the server's names, and the server's names in state and result text are turned back.
//
// Connecting, reading state and taking observations have been run against a RUA 0.2.7 station
// (`node scripts/rua_check.mjs`). SENDING MOTION HAS NOT: expect to fix small things on the first real job.
import { limitOpenings } from "./gripper.js";
import { EventEmitter } from "node:events";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SIDES = ["left", "right"];

/**
 * Decide which server arm plays "left" and which plays "right".
 * @param {{left: string, right: string}} wanted  the configured server names
 * @param {string[]} onServer                      the arm names the server reports
 */
export function resolveArmNames(wanted, onServer) {
  const names = { left: wanted?.left || "left", right: wanted?.right || "right" };
  if (names.left === names.right) throw new Error(`the left and the right arm are both set to "${names.left}"; set RUA_ARM_LEFT and RUA_ARM_RIGHT to two different arms`);
  if (SIDES.every((side) => onServer.includes(names[side]))) return names;
  // A server whose arms are literally called left and right needs no settings.
  if (SIDES.every((side) => onServer.includes(side))) return { left: "left", right: "right" };
  const missing = SIDES.filter((side) => !onServer.includes(names[side])).map((side) => `${side} = "${names[side]}"`);
  throw new Error(
    `the RUA server has ${onServer.length ? `arms ${onServer.map((name) => `"${name}"`).join(", ")}` : "no arms"}, but this app is set to ${missing.join(" and ")}. ` +
      "Both arms must be registered on the same RUA robot. Set RUA_ARM_LEFT and RUA_ARM_RIGHT in .env to the server's names.",
  );
}

export class RuaBackend extends EventEmitter {
  #connecting = null;
  #callSeq = 0;

  constructor({ url, robot = "", token = "", cameras = {}, arms = {}, scene, world, sdk = null }) {
    super();
    this.kind = "rua";
    this.url = url;
    this.robotId = robot;
    this.token = token;
    this.cameraNames = cameras; // { left, mid, right } -> RUA camera names
    this.armNames = { left: arms.left || "left", right: arms.right || "right" }; // our side -> the server's arm name
    this.scene = scene;
    this.world = world;
    this.sdk = sdk;
    this.pressure = "normal";
    this.latestFrames = {};
    this.lastArms = {
      left: { pos: [...scene.park.left], gripper: null, approach: [0, 0, -1], moving: false, holding: null },
      right: { pos: [...scene.park.right], gripper: null, approach: [0, 0, -1], moving: false, holding: null },
    };
    this.specs = null;
  }

  /** Connect in the background; the result is logged by the app. */
  async start() {
    try {
      await this.#connect();
      return { ok: true, detail: `${this.url}, left = "${this.armNames.left}", right = "${this.armNames.right}"` };
    } catch (error) {
      return { ok: false, detail: `${error?.message ?? error}. Is the RUA server running at ${this.url}, and is the SSH tunnel open if it runs on another computer?` };
    }
  }

  async #connect() {
    if (this.tools) return;
    this.#connecting ??= (async () => {
      const sdk = this.sdk ?? (await import("hebbian-rua"));
      const options = {};
      if (this.robotId) options.robot = this.robotId;
      if (this.token) options.bearerToken = this.token;
      const connection = await sdk.connectRobot(this.url, options);
      try {
        const state = await connection.state();
        this.armNames = resolveArmNames(this.armNames, (state?.arms ?? []).map((arm) => arm.arm));
        await connection.connectToRobot({ client: "Dignity harness", record: false });
        const cameras = Object.values(this.cameraNames).filter(Boolean);
        this.tools = sdk.createRobotTools({
          connection,
          arm: this.armNames.right,
          cameras,
          tools: ["run_job", "preview_pose"],
          jobActions: ["pose", "gripper"],
          jobScope: { kind: "named", arms: [this.armNames.left, this.armNames.right] },
        });
        this.connection = connection;
        this.#onState(state);
        connection.onState?.((next) => this.#onState(next));
      } catch (error) {
        connection.close?.();
        throw error;
      }
    })().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  /** RUA ends a session after 30 minutes without use; join again before the next call instead of failing it. */
  async #ready() {
    await this.#connect();
    if (this.connection?.isConnectedToRobot && !this.connection.isConnectedToRobot()) await this.connection.connectToRobot({ client: "Dignity harness", record: false });
  }

  get #renamed() {
    return this.armNames.left !== "left" || this.armNames.right !== "right";
  }

  #sideOf(serverName) {
    return SIDES.find((side) => this.armNames[side] === serverName) ?? null;
  }

  /** A run_job argument with our arm names replaced by the server's. A name the server already knows is kept. */
  #jobForServer(args) {
    if (!this.#renamed || !args || !Array.isArray(args.steps)) return args;
    return {
      ...args,
      steps: args.steps.map((step) =>
        step?.arms && typeof step.arms === "object" ? { ...step, arms: Object.fromEntries(Object.entries(step.arms).map(([name, action]) => [this.armNames[name] ?? name, action])) } : step,
      ),
    };
  }

  /**
   * RUA's text with the server's arm names turned back into left and right. Only quoted names are replaced
   * (RUA reports structured text), because a bare word such as "ran" also occurs in ordinary sentences.
   */
  #textForPlanner(text) {
    if (!this.#renamed || typeof text !== "string") return text;
    let out = text;
    for (const side of SIDES) out = out.replaceAll(`"${this.armNames[side]}"`, `"${side}"`);
    return out;
  }

  /** One line for the planner, in case a server name survives somewhere in RUA's wording. */
  #legend() {
    return this.#renamed ? `Arm names: this robot's own name for "left" is ${this.armNames.left} and for "right" is ${this.armNames.right}. In jobs, always write left and right.` : null;
  }

  /** RUA reports metres and radians on the wire; the page and the world model work in millimetres. */
  #onState(state) {
    for (const arm of state?.arms ?? []) {
      const view = this.lastArms[this.#sideOf(arm.arm)];
      if (!view) continue;
      const position = arm.tool?.position ?? arm.tool_pose?.position ?? arm.pose?.position;
      if (Array.isArray(position)) view.pos = position.map((value) => Math.round(value * 10000) / 10);
      if (typeof arm.gripper_opening === "number") view.gripper = arm.gripper_opening;
      view.moving = arm.mode === "moving";
      view.mode = arm.mode ?? null;
    }
    this.emit("arms", this.armsView());
  }

  toolSpecs() {
    if (!this.specs) throw new Error("tool definitions are loaded by the app before the first step");
    return this.specs;
  }

  /** Tool definitions come from the SDK's offline catalog, so the prompt can be built before connecting. */
  async loadSpecs() {
    const { ruaToolSpecs } = await import("./standin.js");
    this.specs = ruaToolSpecs();
    return this.specs;
  }

  setFrames() {}

  frames() {
    return this.latestFrames;
  }

  armsView() {
    return structuredClone(this.lastArms);
  }

  async observe() {
    await this.#ready();
    const legend = this.#legend();
    const observation = await this.tools.observe(legend ? { note: legend } : undefined);
    const images = {};
    for (const [slot, name] of Object.entries(this.cameraNames)) {
      const bytes = name ? observation.cameras?.[name] : null;
      if (bytes) images[slot] = Buffer.from(bytes).toString("base64");
    }
    this.latestFrames = images;
    this.emit("frames", images);
    this.revisions = observation.revisions; // keyed by the server's arm names, and handed back to it unchanged
    return { text: this.#textForPlanner(observation.text), images, revisions: observation.revisions };
  }

  async runJob(args) {
    const job = limitOpenings(structuredClone(args));
    await this.#ready();
    const startedAt = performance.now();
    this.#callSeq += 1;
    const [result] = await this.tools.execute([{ id: `harness_${this.#callSeq}`, name: "run_job", arguments: this.#jobForServer(job) }], this.revisions);
    const ok = !result.isError && !result.interrupted && !/"state"\s*:\s*"stopped"/.test(result.text);
    return { ok, text: this.#textForPlanner(result.text), ms: Math.round(performance.now() - startedAt), interrupted: result.interrupted };
  }

  async previewPose(args) {
    await this.#ready();
    this.#callSeq += 1;
    const forServer = args && typeof args.arm === "string" ? { ...args, arm: this.armNames[args.arm] ?? args.arm } : args;
    const [result] = await this.tools.execute([{ id: `harness_${this.#callSeq}`, name: "preview_pose", arguments: forServer }], this.revisions);
    return { ok: !result.isError, text: this.#textForPlanner(result.text) };
  }

  /** Halt both arms. Returns once RUA has acknowledged, or after 1.5 s at the latest. */
  async stop() {
    if (!this.connection) return;
    await Promise.race([
      Promise.allSettled([
        this.tools.cancelActiveJobs(),
        ...SIDES.map((side) => this.connection.arm(this.armNames[side], { waitForOutcome: false }).stop()),
      ]),
      sleep(1500),
    ]);
  }

  reset() {
    /* a real robot is put back by hand */
  }

  inject() {}
}
