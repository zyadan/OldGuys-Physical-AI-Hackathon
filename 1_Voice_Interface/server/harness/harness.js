// The control loop. One pass = one planner call = one decision about one small subtask:
//
//   while not finished:
//     observe the robot  ->  ask the planner (system prompt + subtask + state + compressed history + voice + images)
//     ->  run its RUA job  ->  record the result  ->  next pass
//
// The user can speak at any moment. Stop words never come here first: the voice layer halts the arms and calls
// emergencyStop(). Everything else goes to userSaid(), which adds the words to the decision in progress:
//   the robot is busy     -> a quick side call (about 1.3 s) answers the user and judges whether the words
//                            change what is being done right now. If they do: an arm that is moving is halted;
//                            a decision that is still being made (nothing executed yet) is dropped and asked
//                            again at once with the words added. If not, the work goes on and the words reach
//                            the planner with the next pass. A decision is never executed while words that
//                            arrived before it are still being judged.
//   nothing is happening  -> a pass starts at once
import { limitOpenings } from "./gripper.js";
import { EventEmitter } from "node:events";
import { cleftGeometry } from "./geometry.js";
import { firstMessage, followUp, sideMessage } from "./prompts.js";
import { expandWipe } from "./shorthand.js";
import { AFTER_CHECK, buildWorkflow } from "./workflow.js";

const MAX_STEPS_PER_SUBTASK = 16;
const WIPE_SUBTASKS = new Set(["rough_wipe", "fine_wipe"]);
const IDLE_TASK = {
  id: "idle",
  kind: "voice",
  instruction:
    "Nothing is running. If the user is asking for the cleaning to begin, set control to start and say one short sentence. If they ask for some other simple thing the arms can do by themselves (go to the parking position, open or close a gripper, move or lift an arm, look at something with a wrist camera), set control to start_task and put the request in task as one short sentence. Otherwise change nothing.",
  doneWhen: "not applicable",
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One simple thing the user asked for outside the cleaning routine ("go home", "open the left gripper"). */
function freeTask(request, scene) {
  const mm = (point) => `[${point.join(", ")}] mm`;
  return {
    id: "free",
    title: request.length > 40 ? `${request.slice(0, 39)}…` : request,
    kind: "motion",
    instruction: `This is not the cleaning routine. The user asked for one simple thing: "${request}". Do exactly that and nothing more, in as few jobs as you can, one arm per step. "Home", "origin" or "park" means the parking position: left tool at ${mm(scene.park.left)}, right tool at ${mm(scene.park.right)}, gripper pointing down ({"approach": "down", "jaw_yaw_degrees": 0}). Nothing may touch the model or the things on the table unless the request is about them. If the request cannot be done safely or you cannot tell what is meant, do not move: say why in one short sentence and report the subtask as failed.`,
    doneWhen: "the request has been carried out, as far as the job results and the images show",
  };
}

/**
 * The speed limit, enforced here and not left to the planner: no move leaves faster than the cap, and a move
 * that names no speed gets the cap. (Without a speed RUA uses the arm profile's default, about 143 deg/s.)
 */
export function capSpeeds(job, cap) {
  for (const step of Array.isArray(job?.steps) ? job.steps : []) {
    for (const action of Object.values(step?.arms ?? {})) {
      if (!action || typeof action !== "object" || !action.goal) continue;
      const asked = Number(action.max_joint_speed_degrees_per_second);
      action.max_joint_speed_degrees_per_second = Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap;
    }
  }
  return job;
}
const clip = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);

export class Harness extends EventEmitter {
  #looping = null;
  #mid = null;
  #wake = null; // set while the planner is thinking: calling it interrupts the wait for its answer
  #rethink = false; // the decision being made must be made again with the user's new words
  #epoch = 0;
  #seq = 0;
  #stopping = null;

  constructor({ scene, world, robot, model, side = null, quickEffort = null, images = "all", maxSpeed = 45 }) {
    super();
    this.maxSpeed = maxSpeed > 0 ? maxSpeed : 45; // degrees per second, applied to every move that is sent
    this.scene = scene;
    this.world = world;
    this.robot = robot;
    this.model = model; // plans the steps; its thread is chained within a subtask
    this.side = side ?? model; // answers "may this motion go on?" on its own connection, so the thread survives
    this.quickEffort = quickEffort; // reasoning effort for calls that only read the user's words
    this.cameras = images === "none" ? [] : images === "mid" ? ["mid"] : ["mid", "right", "left"];
    this.robot.on("arms", (arms) => this.emit("arms", { arms, world: this.world.snapshot() }));
    this.#init();
  }

  #init() {
    this.phase = "idle"; // idle | running | paused | done
    this.pausedBy = null;
    this.tasks = buildWorkflow(this.scene).map((task) => ({ ...task, status: "pending", steps: 0, ms: 0, entries: 0 }));
    this.cursor = 0;
    this.round = 1;
    // A flow without the question (scene.flow "fixed") starts with the go-ahead already given.
    this.settings = { pressure: "normal", consent: !this.tasks.some((task) => task.id === "ask_consent"), wipesTaken: 0, wipesUsed: 0, wipesTotal: this.scene.wipes.count };
    this.swapping = false; // the wipe in the gripper is being thrown away so that a fresh one can be brought
    this.ending = false;
    this.verdict = null;
    this.finished = []; // one line per finished subtask
    this.current = []; // step lines of the subtask in progress
    this.steps = []; // records for the page
    this.inbox = []; // what the user said and has not been planned around yet
    this.thread = null; // { previousId, callId } while a subtask's thread is open
    this.lastResult = "";
    this.lastOk = true;
    this.thinkingAbout = null;
    this.executing = null;
    this.orientation = null; // the orientation of the right arm's last commanded move
    this.free = null; // the user's words, while one simple request is being carried out instead of the routine
  }

  async reset() {
    this.#epoch += 1;
    this.#wake?.();
    // Stop scheduling tasks before awaiting the interrupted job.
    this.phase = "idle";
    for (const item of this.inbox.splice(0)) item.resolve("");
    await this.robot.stop();
    await this.#looping;
    this.world.reset();
    this.robot.reset();
    this.#init();
    this.#changed();
  }

  // ---- what the voice layer sees ---------------------------------------------------------------------

  isActive() {
    return this.phase === "running";
  }

  missionActive() {
    return this.phase === "running" || this.phase === "paused";
  }

  get task() {
    return this.phase === "idle" || this.phase === "done" ? IDLE_TASK : this.tasks[this.cursor];
  }

  /** The user said something that is not a bare stop word. Resolves with the line to say back, if any. */
  userSaid({ text, reflex = false, src = "voice" }) {
    const item = { text, reflex, src, at: performance.now(), answered: false };
    const answer = new Promise((resolve) => {
      item.resolve = (line) => {
        if (item.answered) return;
        item.answered = true;
        resolve(line ?? "");
      };
    });
    setTimeout(() => item.resolve(""), 25000);
    this.inbox.push(item);

    if (this.phase === "running" && (this.executing || this.thinkingAbout === "step") && this.task.kind !== "voice") this.#triage();
    else this.#kick();
    return answer;
  }

  /** Halt now. Called for stop words and the stop button, before any model is involved. */
  async emergencyStop(by = "reflex") {
    if (this.phase !== "running") return { ok: true, changed: false, note: `not moving; phase is ${this.phase}` };
    const startedAt = performance.now();
    const during = this.executing ? this.task.id : null;
    this.#epoch += 1; // whatever the planner is deciding right now is stale
    this.phase = "paused";
    this.pausedBy = by;
    this.thread = null;
    this.#wake?.(); // drop the request in flight instead of waiting for an answer nobody will use
    const stopped = this.#stopAndBackAway(startedAt);
    // Do not let a quick Continue overlap the simulated withdrawal.
    if (this.scene.wipeOnly) this.#stopping = stopped;
    let stopMs;
    try {
      stopMs = await stopped;
    } finally {
      this.#stopping = null;
    }
    this.lastResult = "The arms were halted by a stop request and are holding still.";
    this.lastOk = false;
    this.emit("paused", { by, during, stopMs });
    this.#changed();
    return { ok: true, changed: true, during, stopMs };
  }

  async #stopAndBackAway(startedAt) {
    await this.robot.stop();
    const elapsed = Math.round(performance.now() - startedAt);
    await this.#backAway();
    return elapsed;
  }

  /** After a halt, take a pad that is against the model 50 mm straight back off it. */
  async #backAway() {
    const arm = this.robot.armsView().right;
    const g = cleftGeometry(this.scene);
    // "Against the model" is judged from position alone, so it also works on a real robot that cannot tell
    // what it holds: in front of (or above) the model, and within 20 mm of where the longest pad would touch.
    const reach = Math.max(this.scene.sponge.reach, this.scene.wipes.reach);
    const near = g.facing(arm.pos) && g.penetration(arm.pos, reach) > -20;
    if (!near) return;
    try {
      await this.robot.observe(); // RUA refuses a job that carries arm revisions from before the stop
      await this.robot.runJob(
        capSpeeds(
          {
            purpose: "Back the pad away from the model after a stop request",
            steps: [{ arms: { right: { goal: { position_mm: g.retreat(arm.pos, 50).map(Math.round), orientation: this.orientation ?? g.orientation }, max_joint_speed_degrees_per_second: 20 } } }],
          },
          this.maxSpeed,
        ),
      );
    } catch (error) {
      this.#log("error", `Could not back away from the surface after the stop: ${error?.message ?? error}`);
    }
  }

  /** The names the voice layer uses for the same things. */
  pause(by) {
    return this.emergencyStop(by);
  }

  snapshot() {
    return { phase: this.phase, paused_by: this.pausedBy, subtask: this.task.id, round: this.round, settings: { ...this.settings } };
  }

  summary() {
    const task = this.task;
    const parts = [`Robot: ${this.phase}${this.phase === "paused" ? ` (by ${this.pausedBy})` : ""}`];
    if (this.phase !== "idle" && this.phase !== "done") parts.push(`subtask ${this.cursor + 1} of ${this.tasks.length}: ${task.id}`, `round ${this.round}`, `pressure ${this.settings.pressure}`);
    if (this.executing) parts.push(`moving: ${this.executing}`);
    if (this.free) parts.push(`a single request, not the cleaning routine: "${this.free}"`);
    else if (!this.settings.consent && this.phase !== "idle") parts.push("consent not given yet");
    if (this.verdict) parts.push(`last check: ${this.verdict}`);
    return `${parts.join("; ")}.`;
  }

  uiState() {
    return {
      mode: "harness",
      free: this.free,
      phase: this.phase === "running" && this.task.kind === "voice" && !this.settings.consent ? "waiting_consent" : this.phase,
      pausedBy: this.pausedBy,
      round: this.round,
      cursor: this.cursor,
      tasks: this.tasks.map(({ id, title, titleEn, status, steps, ms, kind, stage, stageTitle }) => ({ id, title, titleEn, status, steps, ms, kind, stage, stageTitle })),
      settings: { ...this.settings },
      verdict: this.verdict,
      thinking: this.thinkingAbout,
      answering: this.#mid !== null, // the side question is in flight
      executing: this.executing,
      steps: this.steps.slice(-40),
      arms: this.robot.armsView(),
      world: this.world.snapshot(),
      scene: this.scene,
      layout: this.#layout(),
      model: this.model.name,
      robot: this.robot.kind,
    };
  }

  /** What the page needs to draw the scene without repeating the geometry rules. */
  #layout() {
    const g = cleftGeometry(this.scene);
    return { cleft: { pose: g.pose, prone: g.prone, box: g.box, startY: g.startY, endY: g.endY } };
  }

  // ---- internals -------------------------------------------------------------------------------------

  #log(tag, text) {
    this.emit("log", { tag, text });
  }

  #changed() {
    this.emit("state", this.uiState());
  }

  #kick() {
    if (this.#looping) return;
    this.#looping = this.#loop()
      .catch((error) => this.#log("error", `harness loop: ${error?.stack ?? error}`))
      .finally(() => {
        this.#looping = null;
        this.#changed();
        // Words that arrived as the loop was winding down still deserve a pass.
        if (this.inbox.some((item) => !item.planned) && this.phase !== "running") this.#kick();
      });
  }

  async #loop() {
    for (;;) {
      if (this.#stopping) await this.#stopping;
      if (this.phase === "idle" || this.phase === "done" || this.phase === "paused") {
        if (!this.inbox.some((item) => !item.planned)) return;
        await this.#step();
        continue;
      }
      const task = this.tasks[this.cursor];
      if (!task) {
        this.phase = "done";
        return;
      }
      if (task.status !== "active") {
        task.status = "active";
        task.entries += 1;
        this.#changed();
      }
      if (task.kind === "voice" && !this.inbox.some((item) => !item.planned)) {
        if (!task.asked) {
          task.asked = true;
          this.emit("consent_needed", {});
        }
        return; // the user's answer restarts the loop
      }
      await this.#step();
    }
  }

  #history() {
    const lines = [];
    const finished = this.finished.slice(-12);
    if (this.finished.length > finished.length) lines.push(`(${this.finished.length - finished.length} earlier subtasks done)`);
    lines.push(...finished);
    if (this.current.length) lines.push("This subtask so far:", ...this.current.slice(-4));
    return lines.join("\n");
  }

  // A failure between requests still needs a spoken update. Route it through a
  // pending request when possible, so the operator hears the explanation once.
  #reportError(task, voice, message) {
    if (this.phase === "running") {
      this.phase = "paused";
      this.pausedBy = "error";
      this.emit("paused", { by: "error", during: task.id, stopMs: 0 });
    }
    const waiting = voice.find((item) => !item.answered);
    for (const item of voice) item.resolve(item === waiting ? message : "");
    this.inbox = this.inbox.filter((item) => !voice.includes(item));
    if (!waiting) this.emit("say", message);
  }

  async #step() {
    const epoch = this.#epoch;
    const task = this.task;
    if (this.#mid) await this.#mid; // a side call about words that are already here is still running
    const voice = []; // everything the user said that this decision takes into account
    const takeVoice = () => {
      for (const item of this.inbox) {
        if (item.planned) continue;
        item.planned = true;
        voice.push(item);
      }
    };
    takeVoice();
    const giveBack = () => {
      for (const item of voice) item.planned = false;
    };

    const observeStart = performance.now();
    let observed;
    try {
      observed = await this.robot.observe();
    } catch (error) {
      // No robot to read (server down, tunnel closed). Say so and hold, instead of planning blind.
      this.#log("error", `Cannot read the arm state (${this.robot.kind}): ${error?.message ?? error}`);
      if (epoch !== this.#epoch) return giveBack();
      this.#reportError(task, voice, "I can't read the arm positions. Please check the connection and the event log.");
      return;
    }
    const observeMs = Math.round(performance.now() - observeStart);
    const paused = this.phase === "paused" ? this.pausedBy : null;
    const shared = { stateText: observed.text, voice, paused, frames: observed.images, cameras: this.cameras };
    const full = () =>
      firstMessage({ ...shared, note: observed.note, subtask: task, index: this.cursor, total: this.tasks.length, round: this.round, settings: this.settings, lastResult: clip(this.lastResult, 1500), history: this.#history() });
    const meta = () => ({
      phase: this.phase,
      subtask: task,
      round: this.round,
      attempt: task.entries ?? 0,
      settings: { ...this.settings },
      voice,
      lastOk: this.lastOk,
      lastResultText: this.lastResult,
      arms: this.robot.armsView(),
      residue: this.world.residuePercent(),
      padLoad: this.world.held("right")?.load ?? 0,
    });

    // Decide. Nothing is executed until the decision has been made with every word the user has said so far:
    // if words that change the plan arrive while the planner is still thinking, the request in flight is
    // dropped and the same question is asked again at once, with those words added.
    this.thinkingAbout = "step";
    this.#changed();
    const thinkStart = performance.now();
    const wasChained = Boolean(this.thread && this.thread.task === task.id);
    let decision;
    let rethinks = 0;
    try {
      for (;;) {
        this.#rethink = false;
        const interrupted = new Promise((resolve) => {
          this.#wake = () => resolve({ woken: true });
        });
        const chained = this.thread && this.thread.task === task.id;
        const effort = task === IDLE_TASK ? this.quickEffort : null;
        const asking = this.model
          .think({ input: chained ? followUp({ ...shared, callId: this.thread.callId, resultText: clip(this.lastResult, 1500) }) : full(), previousId: chained ? this.thread.previousId : null, effort, meta: meta() })
          .catch((error) => {
            if (!chained || error?.abandoned) throw error;
            this.#log("error", `Continuing the previous step's thread failed (${error.message}); asking again with the full message`);
            this.thread = null;
            return this.model.think({ input: full(), previousId: null, effort, meta: meta() });
          })
          .then((value) => ({ value }), (error) => ({ error }));
        const first = await Promise.race([asking, interrupted]);
        if (first.woken) {
          this.model.abandon?.(); // the answer in flight will not be used
          await asking; // settles at once, as abandoned
        } else if (first.error) {
          throw first.error;
        } else {
          decision = first.value;
          // The decision is here, but words may have arrived a moment ago and still be with the side call.
          while (this.#mid && epoch === this.#epoch) await this.#mid;
        }
        if (epoch !== this.#epoch) break; // a stop or reset: handled below
        if (!this.#rethink) break;
        // Ask again, from a full message: the thread ended with the dropped request.
        decision = null;
        this.thread = null;
        rethinks += 1;
        takeVoice();
        this.#log("steer", `Deciding this step again with what the user just said (re-decision ${rethinks}; the earlier decision was not executed)`);
      }
    } catch (error) {
      this.thinkingAbout = null;
      this.#wake = null;
      this.thread = null;
      this.#log("error", `planner (${this.model.name}): ${error?.message ?? error}`);
      if (epoch !== this.#epoch) return giveBack();
      this.#reportError(task, voice, "The planner couldn't decide the next step. Please check the event log.");
      return;
    }
    this.thinkingAbout = null;
    this.#wake = null;

    if (epoch !== this.#epoch || !decision) {
      // A stop or reset arrived while the planner was thinking. Whatever it was deciding describes a world
      // that is gone; the words it had been given go back to be read by the next decision.
      giveBack();
      this.thread = null;
      this.#log("steer", "A stop arrived while the planner was thinking: that decision is dropped and not executed");
      return;
    }
    const heard = voice;
    this.inbox = this.inbox.filter((item) => !voice.includes(item));

    const d = decision.args ?? {};
    // Shorthand: the planner gave four numbers for a stroke; write the RUA job it stands for.
    let shorthandError = null;
    if (d.action === "wipe") {
      const expanded = expandWipe(this.scene, d.wipe, d.pressure === "gentle" || d.pressure === "normal" ? d.pressure : this.settings.pressure);
      if (expanded.job) d.job = expanded.job;
      else shorthandError = expanded.error;
    }
    const moves = (d.action === "run_job" || d.action === "wipe") && d.job;
    const record = {
      n: (this.#seq += 1),
      task: task.id,
      round: this.round,
      action: d.action ?? "none",
      purpose: d.job?.purpose ?? "",
      memo: d.memo ?? "",
      say: d.say ?? "",
      observeMs,
      thinkMs: Math.round(performance.now() - thinkStart), // until a decision was ready to run, rethinks included
      execMs: 0,
      steered: rethinks,
      shorthand: d.action === "wipe",
      voice: heard.map((item) => item.text),
      tokens: decision.usage
        ? {
            in: decision.usage.input_tokens ?? 0,
            cached: decision.usage.input_tokens_details?.cached_tokens ?? 0,
            out: decision.usage.output_tokens ?? 0,
            reasoning: decision.usage.output_tokens_details?.reasoning_tokens ?? 0,
          }
        : null,
      chained: wasChained && rethinks === 0,
      ok: true,
    };

    // Settings and control first: they decide whether anything may move.
    if (d.pressure === "gentle" || d.pressure === "normal") {
      this.settings.pressure = d.pressure;
      this.robot.pressure = d.pressure;
    }
    if (task.id === "ask_consent" && d.consent === true) this.settings.consent = true;
    if (d.control === "start" && (this.phase === "idle" || this.phase === "done")) {
      const keep = { steps: this.steps, inbox: this.inbox, pressure: this.settings.pressure };
      this.world.reset();
      this.robot.reset();
      this.#init();
      this.steps = keep.steps;
      this.inbox = keep.inbox;
      this.settings.pressure = keep.pressure;
      this.phase = "running";
      this.#log("robot", "Starting the cleaning routine");
    } else if (d.control === "start_task" && typeof d.task === "string" && d.task.trim() && (this.phase === "idle" || this.phase === "done")) {
      // One simple request instead of the routine. The table and the arms are left exactly as they are.
      const keep = { steps: this.steps, inbox: this.inbox, pressure: this.settings.pressure };
      this.#init();
      this.steps = keep.steps;
      this.inbox = keep.inbox;
      this.settings.pressure = keep.pressure;
      this.free = d.task.trim();
      this.tasks = [{ ...freeTask(this.free, this.scene), status: "pending", steps: 0, ms: 0, entries: 0 }];
      this.phase = "running";
      this.#log("robot", `Starting a single request: ${this.free}`);
    } else if (d.control === "resume" && this.phase === "paused") {
      this.phase = "running";
      this.pausedBy = null;
      this.emit("resumed", {});
    } else if (d.control === "pause" && this.phase === "running") {
      this.phase = "paused";
      this.pausedBy = "planner";
      this.emit("paused", { by: "planner", during: task.id, stopMs: 0 });
    } else if (d.control === "end_task" && this.missionActive()) {
      this.#endEarly();
    }

    // Say it: to whoever spoke if someone did, otherwise as the robot's own remark.
    // Words the side call has already answered do not get a second answer.
    // Routine reports are emitted only after successful completion. Still pass
    // through failures, pauses and answers to questions during the task.
    const v4 = this.scene.flow === "fixed" && !this.free && !this.ending;
    const finalReport = v4 && task.id === "park" && d.subtask === "done" && !moves ? d.say : null;
    if (v4 && (finalReport || d.control === "start" || (task.stage && !heard.length && d.subtask !== "failed" && d.control !== "pause"))) record.say = "";
    const waiting = heard.filter((item) => !item.answered);
    if (waiting.length) waiting.forEach((item, i) => item.resolve(i === 0 ? record.say : ""));
    else if (record.say && !heard.length) this.emit("say", record.say);

    // Then the action.
    const stillThisTask = this.phase === "running" && this.task === task && task !== IDLE_TASK;
    let resultText = "No action was taken.";
    if (stillThisTask && shorthandError) {
      resultText = `REFUSED by the harness: ${shorthandError}.`;
      record.ok = false;
    } else if (stillThisTask && moves) {
      if ((WIPE_SUBTASKS.has(task.id) || d.action === "wipe") && !this.settings.consent) {
        resultText = "REFUSED by the harness: the user has not agreed yet, so nothing may touch the model.";
        record.ok = false;
      } else {
        const lastGoal = [...(d.job.steps ?? [])].reverse().find((step) => step?.arms?.right?.goal?.orientation);
        if (lastGoal) this.orientation = lastGoal.arms.right.goal.orientation;
        const simulatedWipe = this.scene.wipeOnly && this.robot.kind === "standin" && task.id === "fine_wipe" && (d.action === "wipe" || d.resumeWipe);
        if (simulatedWipe) delete task.remainingWipe;
        this.executing = d.job.purpose || "job";
        this.#changed();
        let result;
        try {
          result = await this.robot.runJob(limitOpenings(capSpeeds(d.job, this.maxSpeed)));
        } catch (error) {
          result = { ok: false, ms: 0, text: `The robot could not run the job: ${error?.message ?? error}`, broken: true };
          this.#log("error", `RUA could not run the job: ${error?.message ?? error}`);
        }
        this.executing = null;
        record.execMs = result.ms;
        record.ok = result.ok;
        resultText = result.text;
        if (epoch !== this.#epoch) {
          if (simulatedWipe && this.phase === "paused" && Number.isInteger(result.interruptedStep)) {
            // Save the interrupted segment too. The stop may have happened
            // anywhere between waypoints. This state belongs to this task only.
            const right = this.robot.armsView().right;
            task.remainingWipe = { at: right.pos, id: right.holding, steps: d.job.steps.slice(result.interruptedStep) };
            record.interrupted = true;
          }
          // Halted mid-motion. emergencyStop has already set the state; just keep the record.
          record.ok = false;
          record.memo = `${record.memo} [halted by a stop request]`;
          this.#record(task, record);
          return;
        }
      }
    } else if (stillThisTask && d.action === "wait") {
      const ms = Math.min(10, Math.max(0, Number(d.wait_seconds) || 1)) * 1000;
      const until = performance.now() + ms;
      while (performance.now() < until && !this.inbox.length && epoch === this.#epoch) await sleep(50);
      record.execMs = Math.round(ms - Math.max(0, until - performance.now()));
      resultText = "Waited.";
    }
    this.lastResult = resultText;
    this.lastOk = record.ok;
    if (/^The robot could not run the job/.test(resultText) && this.phase === "running") {
      // The link to the robot is gone; asking the planner to try again would only repeat it.
      this.#reportError(task, [], "I couldn't confirm the motion. Please check the arms and the event log.");
      this.#record(task, record);
      return;
    }
    this.thread = decision.callId ? { task: task.id, previousId: decision.id, callId: decision.callId } : null;
    this.#record(task, record);

    if (!stillThisTask) {
      this.thread = null;
      return;
    }
    // Consent is a fact about what the user said, so it alone decides that subtask.
    // "done_after_job": the job just run was the last of the subtask, and its completing is proof enough.
    const finished = task.id === "ask_consent" ? this.settings.consent : (d.subtask === "done" || (d.subtask === "done_after_job" && moves)) && record.ok;
    const needsFinalView = v4 && task.id === "park" && moves;
    if (finished && !needsFinalView) this.#advance(task, d, finalReport);
    else if (task.id !== "ask_consent" && (d.subtask === "failed" || task.steps >= (task.maxSteps ?? MAX_STEPS_PER_SUBTASK))) this.#giveUp(task, d);
  }

  #record(task, record) {
    if (task !== IDLE_TASK) {
      task.steps += 1;
      task.ms += record.thinkMs + record.execMs;
      this.current.push(`- step ${task.steps}: ${record.purpose || record.action} -> ${record.ok ? "ok" : "NOT ok"}; ${record.memo}`);
    }
    this.steps.push(record);
    if (this.steps.length > 200) this.steps.shift();
    this.emit("step", record);
    this.#log("step", `#${record.n} ${task.id}: thought ${record.thinkMs} ms${record.steered ? ` (${record.steered} interruption(s))` : ""}, moved ${record.execMs} ms, ${record.ok ? "ok" : "NOT ok"}. ${record.purpose || record.action}`);
    this.#changed();
  }

  #advance(task, d, finalReport) {
    task.status = "done";
    this.finished.push(`✓ r${this.round} ${task.id}: ${d.memo ?? ""}`);
    this.current = [];
    this.thread = null;
    if (task.stage && !this.ending) {
      const reports = {
        left_supply_sponge: "The sponge is ready in the orange tray.",
        right_discard_sponge: "The rough wipe is complete and the sponge is in the blue box.",
        left_supply_wipe: "The wet wipe is ready in the orange tray.",
        park: finalReport || "The routine is complete. I could not verify the final view.",
      };
      if (reports[task.id]) this.emit("say", reports[task.id]);
    }
    if (task.id === "left_supply_wipe") this.settings.wipesTaken += 1;
    if (task.id === "free") {
      this.phase = "done";
      this.emit("task_done", { task: this.free });
      this.#log("robot", `Single request done: ${this.free}`);
      this.#changed();
      return;
    }
    if (task.id === "right_discard_wipe") this.settings.wipesUsed += 1;
    const indexOf = (id) => this.tasks.findIndex((entry) => entry.id === id);

    if (this.ending && task.id !== "park") {
      this.cursor = indexOf("park");
    } else if (task.id === "check") {
      // The wipe is still in the gripper here. Clean, or out of rounds: on to the next subtask, which throws
      // it away, and then park. Not clean: the same wipe goes again, or, when the planner finds it badly
      // soiled and a fresh one is left, it is thrown away first and the left arm brings the next one.
      const clean = d.clean === true;
      this.verdict = clean ? "clean" : "not clean";
      const again = !clean && this.round < this.scene.limits.maxRounds;
      const fresh = this.settings.wipesTaken < this.scene.wipes.count;
      if (again && d.next === "new_wipe" && fresh) {
        this.swapping = true;
        this.cursor += 1; // right_discard_wipe
        this.#log("robot", "This wipe is badly soiled: throwing it away and bringing the next one");
      } else if (again) {
        this.round += 1;
        this.#repeatFrom(AFTER_CHECK.same_wipe);
      } else {
        this.cursor += 1;
      }
    } else if (task.id === "right_discard_wipe" && this.swapping) {
      this.swapping = false;
      this.round += 1;
      this.#repeatFrom(AFTER_CHECK.new_wipe);
    } else if (task.id === "park") {
      this.phase = "done";
      this.emit("done", { verdict: this.verdict, rounds: this.round });
      if (task.stage) this.#log("robot", this.ending ? "V4 ended early" : `V4 complete · ${task.stage} steps`);
      else this.#log("robot", `Routine finished: ${this.verdict === "clean" ? "judged clean" : `result ${this.verdict ?? "not checked"}`}, ${this.round} round(s)`);
    } else {
      this.cursor += 1;
      if (this.tasks[this.cursor]?.id === "ask_consent" && this.settings.consent) {
        this.tasks[this.cursor].status = "done";
        this.cursor += 1;
      }
    }
    this.#changed();
  }

  /** Go back to an earlier subtask for another round; it and everything after it start afresh. */
  #repeatFrom(id) {
    const from = this.tasks.findIndex((entry) => entry.id === id);
    for (let i = from; i < this.tasks.length; i += 1) Object.assign(this.tasks[i], { status: "pending", steps: 0, ms: 0, asked: false });
    this.cursor = from;
  }

  #giveUp(task, d) {
    task.status = "failed";
    this.phase = "paused";
    this.pausedBy = "failure";
    this.thread = null;
    this.#log("error", `Subtask ${task.id} failed: ${d.memo ?? ""}`);
    this.emit("paused", { by: "failure", during: task.id, stopMs: 0 });
    if (!d.say) this.emit("say", "I couldn't manage that step. I need a person to take a look.");
  }

  /**
   * What the right gripper holds: "sponge", "wipe" or null. The stand-in knows. Real arms cannot tell us, so
   * there it is read off how far the routine has got: the sponge or the wipe from the moment the right arm
   * picks it up until it has been thrown away. When in doubt this says "held", because the
   * put-away subtask then looks at the gripper, while skipping it could park an arm with a pad still in hand.
   */
  #rightHolds() {
    if (this.robot.kind !== "rua") {
      const known = this.robot.armsView().right.holding;
      return known === "sponge" ? "sponge" : known ? "wipe" : null;
    }
    const status = (id) => this.tasks.find((entry) => entry.id === id)?.status ?? "pending";
    if (status("right_pick_wipe") !== "pending" && status("right_discard_wipe") !== "done") return "wipe";
    if (status("right_pick_sponge") !== "pending" && status("right_discard_sponge") !== "done") return "sponge";
    return null;
  }

  /** "That's enough": put away whatever is held, then park. */
  #endEarly() {
    if (this.free) {
      // A single request has nothing to put away: it just ends where it is.
      const current = this.tasks[this.cursor];
      if (current) current.status = "done";
      this.thread = null;
      this.pausedBy = null;
      this.phase = "done";
      this.#log("robot", `The user asked to end; the single request stops here: ${this.free}`);
      return;
    }
    this.ending = true;
    this.swapping = false;
    this.thread = null;
    if (this.phase === "paused") {
      this.phase = "running";
      this.pausedBy = null;
    }
    const holding = this.#rightHolds();
    const id = holding === "sponge" ? "right_discard_sponge" : holding ? "right_discard_wipe" : "park";
    const current = this.tasks[this.cursor];
    if (current && current.status === "active") current.status = "pending";
    // A flow without the put-away subtasks (scene.flow "prompt") goes straight to park, whose wording covers a held pad.
    const target = this.tasks.findIndex((entry) => entry.id === id);
    this.cursor = target >= 0 ? target : this.tasks.findIndex((entry) => entry.id === "park");
    Object.assign(this.tasks[this.cursor], { status: "pending", steps: 0, ms: 0 });
    this.current = [];
    this.#log("robot", "The user asked to end: putting away what is held, then parking");
  }

  /**
   * The user spoke while the robot was busy (deciding a step, or moving). One small, fast call on the side
   * connection answers them and says whether the words change what is being done right now.
   */
  #triage() {
    if (this.#mid) return; // one at a time; words that pile up are read by the next pass
    this.#mid = (async () => {
      const epoch = this.#epoch;
      const voice = this.inbox.filter((item) => !item.planned && !item.triaged);
      if (!voice.length) return;
      for (const item of voice) item.triaged = true;
      queueMicrotask(() => this.#changed());
      const mode = this.executing ? "moving" : "planning";
      const startedAt = performance.now();
      let decision;
      try {
        decision = await this.side.think({
          input: sideMessage({ mode, subtask: this.task, purpose: this.executing, progress: this.#progress(), settings: this.settings, voice }),
          previousId: null,
          effort: this.quickEffort,
          meta: { mid: true, phase: this.phase, subtask: this.task, settings: { ...this.settings }, voice },
        });
      } catch (error) {
        this.#log("error", `planner (side question): ${error?.message ?? error}`);
        return;
      }
      if (epoch !== this.#epoch) return; // a stop came in meanwhile; the next pass reads the words
      const d = decision.args ?? {};
      const before = this.settings.pressure;
      if (d.pressure === "gentle" || d.pressure === "normal") {
        this.settings.pressure = d.pressure;
        this.robot.pressure = d.pressure;
      }
      voice.forEach((item, i) => item.resolve(i === 0 ? d.say ?? "" : ""));
      const words = voice.map((item) => item.text).join(" ");
      const changesPlan = Boolean(d.interrupt) || this.settings.pressure !== before;
      const ms = Math.round(performance.now() - startedAt);

      if (d.control === "end_task") {
        this.#log("steer", `Heard "${words}": the user wants to end; judged in ${ms} ms`);
        if (this.executing) await this.robot.stop();
        this.#endEarly();
        for (const item of voice) item.planned = true;
        this.inbox = this.inbox.filter((item) => !item.planned);
      } else if (this.executing) {
        this.#log("steer", `Heard "${words}" during a motion: ${d.interrupt ? "halting the motion now" : "letting the motion finish"}; judged in ${ms} ms`);
        if (d.interrupt) await this.robot.stop(); // the running job ends as "stopped"; the next pass plans from there
      } else if (changesPlan && this.thinkingAbout === "step") {
        // Our own "add it to the thinking": the decision that has not been executed is dropped, and the step
        // loop asks again right away with these words in the message.
        this.#rethink = true;
        this.#wake?.();
        this.#log("steer", `Heard "${words}" while thinking: the plan must change; judged in ${ms} ms. Dropping the unexecuted decision and deciding again with these words`);
      } else if (changesPlan) {
        // The motion that was running has ended and the next step has not been asked for yet: it will be
        // planned with these words, so there is nothing to drop.
        this.#log("steer", `Heard "${words}": judged in ${ms} ms. The last motion has just finished, so the next step is planned with these words`);
      } else {
        this.#log("steer", `Heard "${words}" ${this.thinkingAbout === "step" ? "while thinking" : "between steps"}: it does not change the plan and has been answered; judged in ${ms} ms. The planner gets these words with the next step`);
      }
      this.#changed();
    })().finally(() => {
      this.#mid = null;
      // Words that arrived during the side call get their own turn.
      if (this.phase === "running" && this.inbox.some((item) => !item.planned && !item.triaged) && (this.executing || this.thinkingAbout === "step")) this.#triage();
    });
  }

  /** Two lines for the side question: what is done and what is left. */
  #progress() {
    const done = this.tasks.filter((task) => task.status === "done").map((task) => task.id);
    const left = this.tasks.filter((task) => task.status !== "done").map((task) => task.id);
    return `Round ${this.round} of at most ${this.scene.limits.maxRounds}. Done: ${done.join(", ") || "nothing yet"}. Still to do: ${left.join(", ") || "nothing"}.`;
  }
}
