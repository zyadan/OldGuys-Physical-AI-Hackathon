// The harness loop, run offline: stand-in robot at high speed, rule-based planner, no API calls, no sound.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Harness, capSpeeds } from "../server/harness/harness.js";
import { stepTool, systemPrompt } from "../server/harness/prompts.js";
import { prepareRobot, releaseArms } from "../server/harness/rua_setup.js";
import { ScriptedPlanner } from "../server/harness/scripted.js";
import { expandWipe } from "../server/harness/shorthand.js";
import { StandInRobot, ruaToolSpecs } from "../server/harness/standin.js";
import { World, loadScene } from "../server/harness/world.js";
import { stopPattern } from "../server/prompts.js";

const SPEED = 40;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rig({ thinkMs = 3, planner = null, flow = null } = {}) {
  const scene = loadScene(null);
  if (flow) scene.flow = flow;
  const world = new World(scene);
  const robot = new StandInRobot({ scene, world, speed: SPEED });
  const model = planner ?? new ScriptedPlanner({ scene, thinkMs });
  const side = new ScriptedPlanner({ scene, thinkMs: 3 });
  const harness = new Harness({ scene, world, robot, model, side, lang: "en", images: "none" });
  const events = [];
  for (const name of ["paused", "resumed", "consent_needed", "done", "say"]) harness.on(name, (payload) => events.push({ name, payload }));
  const until = async (check, ms = 8000) => {
    const started = performance.now();
    while (!check()) {
      if (performance.now() - started > ms) throw new Error(`timed out; phase ${harness.phase}, subtask ${harness.task.id}`);
      await sleep(2);
    }
  };
  const task = (id) => harness.tasks.find((entry) => entry.id === id);
  return { scene, world, robot, model, harness, events, until, task };
}

async function startAndConsent(r) {
  r.harness.userSaid({ text: "Please clean me up" });
  await r.until(() => r.events.some((event) => event.name === "consent_needed"));
  return r.harness.userSaid({ text: "Yes, go ahead" });
}

test("the whole routine: left arm supplies through the tray, right arm wipes, everything used ends in the waste box", async () => {
  const r = rig();
  await startAndConsent(r);
  await r.until(() => r.harness.phase === "done");
  const where = Object.fromEntries(r.world.objects.map((object) => [object.id, object.in]));
  assert.equal(where.sponge, "wasteBox", "the used sponge is thrown away, not put back");
  assert.equal(where.wipe1, "wasteBox");
  assert.equal(r.harness.verdict, "clean");
  assert.ok(r.world.residuePercent() < 8, `residue ${r.world.residuePercent()}`);
  assert.equal(r.robot.armsView().right.holding, null);
  assert.equal(r.robot.armsView().left.holding, null);
  assert.ok(r.harness.tasks.every((entry) => entry.status === "done"));
  assert.deepEqual(r.robot.armsView().left.pos, r.scene.park.left);
  // Every wipe that left the supply ended in the waste box; the rest are still where they were laid out.
  const taken = r.harness.settings.wipesTaken;
  assert.ok(taken >= 1 && taken <= r.scene.wipes.count);
  assert.equal(r.harness.settings.wipesUsed, taken);
  for (let i = 1; i <= r.scene.wipes.count; i += 1) assert.equal(where[`wipe${i}`], i <= taken ? "wasteBox" : "supply");
  // The order: the left arm brings each thing to the tray before the right arm takes it, and the check comes
  // while the wipe is still held.
  const first = (id) => r.harness.steps.find((step) => step.task === id)?.n ?? Infinity;
  const last = (id) => r.harness.steps.findLast((step) => step.task === id)?.n ?? -1;
  assert.ok(first("left_supply_sponge") < first("right_pick_sponge"));
  assert.ok(last("right_discard_sponge") < first("left_supply_wipe"));
  assert.ok(first("left_supply_wipe") < first("right_pick_wipe"));
  assert.ok(last("check") < last("right_discard_wipe"), "the wipe is thrown away only after the last check");
});

test("nothing touches the model before the user agrees", async () => {
  const r = rig();
  r.harness.userSaid({ text: "Please clean me up" });
  await r.until(() => r.events.some((event) => event.name === "consent_needed"));
  await sleep(120);
  assert.equal(r.harness.uiState().phase, "waiting_consent");
  assert.equal(r.world.residuePercent(), 100);
  assert.equal(r.robot.armsView().right.holding, "sponge");
  // Something that is not agreement leaves it waiting.
  await r.harness.userSaid({ text: "Hmm, not yet" });
  await sleep(60);
  assert.equal(r.harness.settings.consent, false);
  assert.equal(r.world.residuePercent(), 100);
  await r.harness.userSaid({ text: "Okay, go ahead" });
  await r.until(() => r.world.residuePercent() < 100);
  assert.equal(r.harness.settings.consent, true);
  await r.harness.reset();
});

test("a wiping job sent without consent is refused by the harness itself", async () => {
  const scene = loadScene(null);
  // A planner that skips the question and goes straight for the model.
  const rogue = {
    name: "rogue",
    thinking: false,
    abandon: () => false,
    async think({ meta }) {
      const args =
        meta.phase === "idle"
          ? { action: "none", subtask: "continue", memo: "", control: "start" }
          : meta.subtask.id === "rough_wipe"
            ? { action: "run_job", subtask: "continue", memo: "", job: { purpose: "wipe", steps: [{ arms: { right: { goal: { position_mm: [260, -10, 100], orientation: { approach: "forward", jaw_yaw_degrees: 0 } } } } }] } }
            : { action: "none", subtask: "done", memo: "skipped" };
      return { id: "x", callId: "c", args, text: "", ms: 1, usage: null, steersApplied: 0, steersLost: [] };
    },
  };
  const r = rig({ planner: rogue });
  // Force the cursor past the consent question, as a confused planner might try to.
  r.harness.userSaid({ text: "start" });
  await r.until(() => r.harness.task.id === "ask_consent");
  r.harness.cursor = r.harness.tasks.findIndex((entry) => entry.id === "rough_wipe");
  r.harness.userSaid({ text: "go" });
  await r.until(() => r.harness.steps.some((step) => step.task === "rough_wipe"));
  const step = r.harness.steps.find((entry) => entry.task === "rough_wipe");
  assert.equal(step.ok, false);
  assert.equal(step.execMs, 0);
  assert.match(r.harness.lastResult, /REFUSED/);
  assert.deepEqual(r.robot.armsView().right.pos, scene.park.right);
  await r.harness.reset();
});

test("a stop word path: halts mid-wipe, backs off, stays paused until asked to continue", async () => {
  const r = rig();
  await startAndConsent(r);
  await r.until(() => r.world.contact);
  const before = r.world.residuePercent();
  const result = await r.harness.emergencyStop("reflex");
  assert.equal(result.changed, true);
  assert.ok(result.stopMs < 100, `stop took ${result.stopMs} ms`);
  assert.equal(r.harness.phase, "paused");
  assert.equal(r.world.contact, false, "the pad was taken off the model");
  await sleep(150);
  assert.equal(r.harness.phase, "paused");
  assert.ok(Math.abs(r.world.residuePercent() - before) < 12);
  // Saying only that it hurts does not resume.
  await r.harness.userSaid({ text: "that hurts", reflex: true });
  await sleep(60);
  assert.equal(r.harness.phase, "paused");
  assert.equal(r.harness.settings.pressure, "gentle");
  await r.harness.userSaid({ text: "okay, continue" });
  await r.until(() => r.harness.phase === "done");
  assert.ok(r.events.some((event) => event.name === "resumed"));
});

test("a request while an arm is moving is taken in without halting the motion", async () => {
  const r = rig();
  await startAndConsent(r);
  await r.until(() => r.task("rough_wipe").status === "active" && r.harness.executing);
  const line = await r.harness.userSaid({ text: "a bit gentler please" });
  assert.match(line, /gentler/i);
  assert.equal(r.harness.settings.pressure, "gentle");
  assert.equal(r.harness.phase, "running");
  assert.equal(r.events.filter((event) => event.name === "paused").length, 0);
  await r.until(() => r.harness.phase === "done");
});

test("new words while the planner is thinking: the unexecuted decision is dropped and made again with them", async () => {
  const r = rig({ thinkMs: 60 });
  await startAndConsent(r);
  await r.until(() => r.task("rough_wipe").status === "active" && r.harness.thinkingAbout === "step");
  const stepsBefore = r.harness.steps.length;
  const line = await r.harness.userSaid({ text: "gentler please" });
  assert.match(line, /gentler/i, "answered by the side call, not after the re-think");
  await r.until(() => r.harness.steps.length > stepsBefore);
  const step = r.harness.steps[stepsBefore];
  assert.equal(step.steered, 1, "this step was decided twice");
  assert.equal(r.model.dropped, 1, "the first request was dropped");
  assert.deepEqual(step.voice, ["gentler please"], "the second request carried the words");
  assert.match(step.purpose, /gentle pressure/, "so the job that ran was the gentle one");
  assert.equal(r.harness.steps.filter((entry) => /normal pressure/.test(entry.purpose) && entry.n > stepsBefore).length, 0, "nothing planned before the words was executed");
  await r.harness.reset();
});

test("a question while the planner is thinking is answered on the side and does not restart the thinking", async () => {
  const r = rig({ thinkMs: 60 });
  await startAndConsent(r);
  await r.until(() => r.task("rough_wipe").status === "active" && r.harness.thinkingAbout === "step");
  const stepsBefore = r.harness.steps.length;
  await r.harness.userSaid({ text: "how much longer?" });
  await r.until(() => r.harness.steps.length > stepsBefore + 1);
  assert.equal(r.harness.steps[stepsBefore].steered, 0);
  assert.equal(r.model.dropped, 0);
  assert.deepEqual(r.harness.steps[stepsBefore + 1].voice, ["how much longer?"], "the planner still gets to read it with the next step");
  await r.harness.reset();
});

test("a stop while the planner is thinking: the request is dropped at once and nothing from it runs", async () => {
  const r = rig({ thinkMs: 80 });
  await startAndConsent(r);
  await r.until(() => r.task("rough_wipe").status === "active" && r.harness.thinkingAbout === "step" && !r.harness.executing);
  const steps = r.harness.steps.length;
  await r.harness.emergencyStop("reflex");
  await sleep(200);
  assert.equal(r.harness.steps.length, steps, "the stale decision did not become a step");
  assert.equal(r.model.dropped, 1, "the loop did not wait for an answer nobody would use");
  assert.equal(r.harness.phase, "paused");
  assert.equal(r.harness.executing, null);
  await r.harness.reset();
});

test("a missed grasp is noticed from the result and tried again", async () => {
  const r = rig();
  r.robot.inject();
  r.harness.userSaid({ text: "Please clean me up" });
  await r.until(() => r.events.some((event) => event.name === "consent_needed"));
  // The first grasp of the routine is the left arm taking the sponge from the supplies.
  const picks = r.harness.steps.filter((step) => step.task === "left_supply_sponge" && /picks the sponge up/.test(step.purpose));
  assert.equal(picks.length, 2, "picked twice");
  assert.equal(r.robot.armsView().right.holding, "sponge");
  await r.harness.reset();
});

test('"that\'s enough" ends early: the held pad is put away and the arms park', async () => {
  const r = rig();
  await startAndConsent(r);
  await r.until(() => r.task("rough_wipe").status === "active" && r.harness.executing);
  await r.harness.userSaid({ text: "that's enough, finish" });
  await r.until(() => r.harness.phase === "done");
  assert.equal(r.world.objects.find((object) => object.id === "sponge").in, "wasteBox");
  assert.equal(r.robot.armsView().right.holding, null);
  assert.equal(r.task("fine_wipe").status, "pending", "the fine wipe never ran");
  assert.equal(r.world.objects.find((object) => object.id === "wipe1").in, "supply", "no wipe was fetched");
});

test("still dirty after a round: wipes again, and gives up after the round limit", async () => {
  const r = rig();
  // Make the smear impossible to remove, so every check fails.
  r.world.onArms = () => {};
  await startAndConsent(r);
  await r.until(() => r.harness.phase === "done", 20000);
  assert.equal(r.harness.round, r.scene.limits.maxRounds);
  assert.match(r.harness.verdict, /not clean/);
  assert.equal(r.harness.steps.filter((step) => step.task === "check" && step.action === "none").length, r.scene.limits.maxRounds);
  // The wipe never picked anything up, so it was never judged soiled: one wipe did every round.
  assert.equal(r.harness.settings.wipesTaken, 1);
  assert.equal(r.harness.settings.wipesUsed, 1);
  assert.equal(r.robot.armsView().right.holding, null);
});

test("a badly soiled wipe is thrown away and the left arm brings the next one; with none left the same wipe goes on", async () => {
  const scene = loadScene(null);
  // A planner that calls the wipe soiled at every check.
  const fussy = (inner) => ({
    name: "fussy",
    get thinking() {
      return inner.thinking;
    },
    abandon: () => inner.abandon(),
    async think(request) {
      const result = await inner.think(request);
      if (request.meta.subtask?.id === "check" && result.args.subtask === "done") result.args = { ...result.args, clean: false, next: "new_wipe" };
      return result;
    },
  });
  const r = rig({ planner: fussy(new ScriptedPlanner({ scene, thinkMs: 3 })) });
  await startAndConsent(r);
  await r.until(() => r.harness.phase === "done", 30000);
  const where = Object.fromEntries(r.world.objects.map((object) => [object.id, object.in]));
  // Three wipes in the supply: each is used for one fine wipe and replaced; the last one has to go again.
  assert.equal(r.harness.settings.wipesTaken, scene.wipes.count);
  for (let i = 1; i <= scene.wipes.count; i += 1) assert.equal(where[`wipe${i}`], "wasteBox");
  assert.equal(r.harness.round, scene.limits.maxRounds);
  const order = r.harness.steps.filter((step) => ["check", "right_discard_wipe", "left_supply_wipe", "right_pick_wipe", "fine_wipe"].includes(step.task)).map((step) => step.task);
  const compact = order.filter((id, i) => id !== order[i - 1]).join(" > ");
  assert.ok(compact.startsWith("left_supply_wipe > right_pick_wipe > fine_wipe > check > right_discard_wipe > left_supply_wipe > right_pick_wipe > fine_wipe > check"), compact);
  assert.ok(compact.endsWith("fine_wipe > check > fine_wipe > check > right_discard_wipe"), `with no fresh wipe left the same one goes again: ${compact}`);
  assert.equal(r.robot.armsView().right.holding, null);
});

test("stand-in follows RUA's job rules: refusals, clearance, stopping short on the model", async () => {
  const scene = loadScene(null);
  const world = new World(scene);
  const robot = new StandInRobot({ scene, world, speed: SPEED });
  const forward = { approach: "forward", jaw_yaw_degrees: 0 };
  const down = { approach: "down", jaw_yaw_degrees: 0 };
  const far = await robot.runJob({ purpose: "too far", steps: [{ arms: { right: { goal: { position_mm: [600, -10, 100], orientation: forward } } } }] });
  assert.equal(far.ok, false);
  assert.match(far.text, /unreachable/);
  const close = await robot.runJob({ purpose: "too close", steps: [{ arms: { right: { goal: { position_mm: [scene.park.left[0], scene.park.left[1] - 70, scene.park.left[2]], orientation: down } } } }] }); // 70 mm from the parked left gripper
  assert.match(close.text, /clearance/);
  // Bare jaws driven into the model stop at its face.
  const press = await robot.runJob({ purpose: "press", steps: [{ arms: { right: { goal: { position_mm: [scene.model.cleftX + 20, (scene.model.cleftStartY + scene.model.cleftEndY) / 2, scene.model.cleftZ], orientation: forward } } } }] });
  assert.equal(press.ok, false);
  assert.match(press.text, /short of the target/);
  assert.ok(robot.armsView().right.pos[0] <= scene.model.cleftX);
  const empty = await robot.runJob({ purpose: "", steps: [] });
  assert.match(empty.text, /malformed/);
});

test("the planner is given RUA's own run_job schema, and the prompt names the scene", () => {
  const scene = loadScene(null);
  const tool = stepTool(ruaToolSpecs(), scene);
  const arm = tool.parameters.properties.job.properties.steps.items.properties.arms.properties.right;
  assert.ok(arm.properties.goal.properties.position_mm, "pose goals in millimetres");
  assert.equal(arm.properties.gripper_opening.maximum, 0.5);
  assert.equal(arm.properties.waypoints.items.properties.gripper_opening.maximum, 0.5);
  assert.deepEqual(tool.parameters.properties.subtask.enum, ["continue", "done", "done_after_job", "failed"]);
  assert.deepEqual(tool.parameters.properties.action.enum, ["run_job", "wipe", "wait", "none"]);
  assert.deepEqual(tool.parameters.properties.wipe.required, ["contact_x", "from_y", "to_y"]);
  const prone = loadScene("config/scene_prone.json");
  assert.deepEqual(stepTool(ruaToolSpecs(), prone).parameters.properties.wipe.required, ["contact_z", "from_y", "to_y"]);
  assert.match(systemPrompt(prone, "zh"), /lying face down/);
  assert.match(systemPrompt(prone, "zh"), /"approach": "down"/);
  assert.match(systemPrompt(scene, "zh"), /lying on their side/);
  assert.match(systemPrompt(scene, "zh"), /runs left to right, along Y/);
  const prompt = systemPrompt(scene, "zh");
  assert.match(prompt, /Orange tray: between the two arms/);
  assert.match(prompt, /Blue waste box: to the right of the right arm/);
  assert.match(prompt, /Supplies, on the table to the left of the left arm/);
  assert.deepEqual(tool.parameters.properties.next.enum, ["same_wipe", "new_wipe"]);
  assert.ok(prompt.includes(`[${scene.tray.center[0]}, ${scene.tray.center[1]}]`));
});

test("stop words come from an editable list", () => {
  const pattern = stopPattern({ en: ["stop", "too hard"], zh: ["停", "疼"] });
  assert.ok(pattern.test("please STOP now"));
  assert.ok(pattern.test("that is too hard"));
  assert.ok(pattern.test("有点疼"));
  assert.ok(!pattern.test("nonstop service")); // English words match whole words only
  assert.ok(!pattern.test("轻一点"));
  assert.ok(!stopPattern({ en: [], zh: [] }).test("stop"));
});

test("wipe shorthand: a few numbers become an ordinary RUA job along the cleft, in either pose", () => {
  // Side-lying: the cleft is a horizontal line on the face toward the arms. In along +X, stroke along Y.
  const scene = loadScene(null);
  const z = scene.model.cleftZ;
  const a = scene.model.cleftStartY;
  const b = scene.model.cleftEndY;
  const mid = (a + b) / 2;
  const cx = scene.model.cleftX - scene.sponge.reach; // tool-point X at which the sponge touches
  const { job } = expandWipe(scene, { contact_x: cx, from_y: a, to_y: b }, "normal");
  assert.deepEqual(job.steps.map((step) => step.arms.right.goal.position_mm), [
    [cx - 40, a, z], // free air, 40 mm in front of the surface
    [cx, a, z], // in to contact
    [cx, mid, z], // along the cleft, no more than 50 mm a move
    [cx, b, z],
    [cx - 40, b, z], // straight back
  ]);
  assert.ok(job.steps.every((step) => step.arms.right.goal.orientation.approach === "forward"));
  assert.equal(job.steps[1].arms.right.max_joint_speed_degrees_per_second, 20);
  assert.equal(expandWipe(scene, { contact_x: cx, from_y: a, to_y: b }, "gentle").job.steps[1].arms.right.max_joint_speed_degrees_per_second, 12);
  assert.equal(expandWipe(scene, { contact_x: cx, from_y: a, to_y: b, strokes: 3 }, "normal").job.steps.length, 15);
  assert.match(expandWipe(scene, { contact_x: cx, from_y: a }, "normal").error, /needs the numbers/);
  assert.match(expandWipe(scene, { contact_x: scene.model.cleftX + 70, from_y: a, to_y: b }, "normal").error, /inside the model/);
  assert.match(expandWipe(scene, { contact_x: cx, from_y: a + 250, to_y: b }, "normal").error, /along the cleft/);

  // Face down: the cleft is on top. In along -Z, stroke along Y, out along +Z.
  const prone = loadScene("config/scene_prone.json");
  const x = prone.model.cleftX;
  const down = expandWipe(prone, { contact_z: 155, from_y: a, to_y: b }, "normal").job;
  assert.deepEqual(down.steps.map((step) => step.arms.right.goal.position_mm), [
    [x, a, 195], // free air, 40 mm above the surface
    [x, a, 155], // down to contact
    [x, mid, 155],
    [x, b, 155],
    [x, b, 195], // straight up
  ]);
  assert.ok(down.steps.every((step) => step.arms.right.goal.orientation.approach === "down"));
  assert.match(expandWipe(prone, { contact_z: 60, from_y: a, to_y: b }, "normal").error, /inside the model/);
  assert.match(expandWipe(prone, { contact_x: cx, from_y: a, to_y: b }, "normal").error, /needs the numbers contact_z/);
});

test("a planner that answers with the shorthand: the stroke runs, removes soil, and needs consent like any wipe", async () => {
  const scene = loadScene(null);
  const contact = scene.model.cleftX - scene.sponge.reach + 4;
  const short = {
    name: "shorthand",
    thinking: false,
    abandon: () => false,
    inner: new ScriptedPlanner({ scene, thinkMs: 2 }),
    async think({ meta }) {
      if (meta.subtask.id === "rough_wipe" && meta.phase === "running") {
        const stroke = { contact_x: contact, from_y: scene.model.cleftStartY, to_y: scene.model.cleftEndY };
        if (!meta.settings.consent) {
          this.early = (this.early ?? 0) + 1;
          const args = this.early === 1 ? { action: "wipe", wipe: stroke, subtask: "continue", memo: "tried early" } : { action: "wait", wait_seconds: 5, subtask: "continue", memo: "holding" };
          return { id: "s", callId: "c", args, text: "", ms: 1, usage: null };
        }
        this.strokes = (this.strokes ?? 0) + 1;
        const args = this.strokes <= 2 ? { action: "wipe", wipe: stroke, subtask: this.strokes === 2 ? "done_after_job" : "continue", memo: "stroke sent" } : { action: "none", subtask: "done", memo: "" };
        return { id: "s", callId: "c", args, text: "", ms: 1, usage: null };
      }
      return this.inner.think({ meta });
    },
  };
  const r = rig({ planner: short });
  r.harness.userSaid({ text: "Please clean me up" });
  await r.until(() => r.events.some((event) => event.name === "consent_needed"));
  // Jump ahead without consent: the shorthand is refused exactly like a written job.
  r.harness.cursor = r.harness.tasks.findIndex((entry) => entry.id === "rough_wipe");
  r.harness.userSaid({ text: "go" });
  await r.until(() => r.harness.steps.some((step) => step.task === "rough_wipe"));
  const early = r.harness.steps.find((step) => step.task === "rough_wipe");
  assert.equal(early.ok, false);
  assert.equal(early.execMs, 0);
  assert.equal(r.world.residuePercent(), 100);
  // With consent it runs.
  r.harness.settings.consent = true;
  r.harness.userSaid({ text: "go on" });
  await r.until(() => r.task("rough_wipe").status === "done");
  const strokes = r.harness.steps.filter((step) => step.shorthand && step.ok);
  assert.equal(strokes.length, 2);
  assert.match(strokes[0].purpose, /One wiping stroke at contact X/);
  assert.ok(r.world.residuePercent() < 40, `residue ${r.world.residuePercent()}`);
  assert.equal(r.world.contact, false, "ends clear of the surface");
  await r.harness.reset();
});

test("speed cap: enforced in code on every move, and a move with no speed gets the cap", async () => {
  const goal = { position_mm: [200, 0, 140], orientation: { approach: "down", jaw_yaw_degrees: 0 } };
  const job = capSpeeds({ purpose: "x", steps: [{ arms: { right: { goal, max_joint_speed_degrees_per_second: 90 } } }, { arms: { right: { goal } } }, { arms: { right: { goal, max_joint_speed_degrees_per_second: 8 } } }, { arms: { right: { gripper_opening: 1 } } }] }, 15);
  assert.deepEqual(job.steps.map((step) => step.arms.right.max_joint_speed_degrees_per_second), [15, 15, 8, undefined]);

  // And the loop applies it to what the planner sends, shorthand included.
  const scene = loadScene(null);
  const world = new World(scene);
  const robot = new StandInRobot({ scene, world, speed: SPEED });
  const sent = [];
  const run = robot.runJob.bind(robot);
  robot.runJob = (args) => {
    sent.push(structuredClone(args));
    return run(args);
  };
  const harness = new Harness({ scene, world, robot, model: new ScriptedPlanner({ scene, thinkMs: 2 }), side: new ScriptedPlanner({ scene, thinkMs: 2 }), lang: "en", images: "none", maxSpeed: 10 });
  let asked = false;
  harness.on("consent_needed", () => {
    asked = true;
  });
  harness.userSaid({ text: "Please clean me up" });
  while (!asked) await sleep(2);
  const speeds = sent.flatMap((job) => job.steps.flatMap((step) => Object.values(step.arms).filter((action) => action.goal).map((action) => action.max_joint_speed_degrees_per_second)));
  assert.ok(speeds.length > 5);
  assert.ok(speeds.every((value) => value <= 10), `speeds sent: ${speeds.join(", ")}`);
  await harness.reset();
});

test("face-down pose: the whole routine runs, the pad comes from above, and a stop lifts it straight up", async () => {
  // Exercise the checked routine with the face-down geometry, independently of the V4 app default.
  const scene = { ...loadScene(null), model: loadScene("config/scene_prone.json").model };
  const world = new World(scene);
  const robot = new StandInRobot({ scene, world, speed: SPEED });
  const harness = new Harness({ scene, world, robot, model: new ScriptedPlanner({ scene, thinkMs: 2 }), side: new ScriptedPlanner({ scene, thinkMs: 2 }), lang: "en", images: "none" });
  let asked = false;
  harness.on("consent_needed", () => {
    asked = true;
  });
  const until = async (check) => {
    const started = performance.now();
    while (!check()) {
      if (performance.now() - started > 8000) throw new Error(`timed out; phase ${harness.phase}, subtask ${harness.task.id}`);
      await sleep(2);
    }
  };
  harness.userSaid({ text: "Please clean me up" });
  await until(() => asked);
  assert.deepEqual(robot.armsView().right.approach, [0, 0, -1], "hovering above the cleft, gripper down");
  assert.ok(robot.armsView().right.pos[2] > scene.model.cleftZ + scene.sponge.reach + 40);
  harness.userSaid({ text: "Yes, go ahead" });
  await until(() => world.contact);
  const before = robot.armsView().right.pos;
  await harness.emergencyStop("reflex");
  const after = robot.armsView().right.pos;
  assert.equal(world.contact, false);
  assert.ok(after[2] - before[2] > 40, `lifted ${after[2] - before[2]} mm`);
  assert.ok(Math.abs(after[0] - before[0]) < 2 && Math.abs(after[1] - before[1]) < 2, "straight up, not sideways");
  await harness.userSaid({ text: "okay, continue" });
  await until(() => harness.phase === "done");
  assert.equal(harness.verdict, "clean");
  assert.equal(world.objects.find((object) => object.id === "sponge").in, "wasteBox");
  assert.equal(world.objects.find((object) => object.id === "wipe1").in, "wasteBox");
});

test("layout: supplies left of the left arm, tray between the arms, waste box right of the right arm, model in between and forward", () => {
  for (const file of [null, "config/scene_prone.json"]) {
    const scene = loadScene(file);
    const { tray, wasteBox: waste, model, bases } = scene;
    assert.equal(tray.color, "orange");
    assert.equal(waste.color, "blue");
    assert.ok(tray.center[1] - tray.size[1] / 2 > bases.right[1] && tray.center[1] + tray.size[1] / 2 < bases.left[1], "the tray lies between the two arms");
    assert.ok(waste.center[1] + waste.size[1] / 2 < bases.right[1], "the waste box is to the right of the right arm");
    const world = new World(scene);
    const g = world.cleft;
    // On the real table the model stands forward of the right arm: to the right of the tray, and further
    // forward than both the tray and the waste box.
    assert.ok(g.box.max[1] < tray.center[1] - tray.size[1] / 2, "the model stands to the right of the tray");
    assert.ok(model.cleftX > tray.center[0] && g.box.min[0] >= waste.center[0] + waste.size[0] / 2 - 1, "and further forward than the tray and the waste box");
    // Both grippers start empty; the sponge and the wipes wait to the left of the left arm.
    assert.equal(world.held("left"), null);
    assert.equal(world.held("right"), null);
    const wipes = world.objects.filter((object) => object.kind === "wipe");
    assert.equal(wipes.length, scene.wipes.count);
    for (const object of world.objects) {
      assert.equal(object.in, "supply");
      assert.ok(object.pos[1] > bases.left[1] + 60, `${object.id} is to the left of the left arm`);
    }
    if (wipes.length > 1) assert.equal(wipes[1].pos[0] - wipes[0].pos[0], scene.wipes.spacing, "the wipes lie in a row running forward");
    // A gripper that closes well off-centre takes hold of nothing.
    const [wx, wy, wz] = wipes[0].pos;
    assert.equal(world.graspCandidate("left", [wx, wy - 20, wz]), null);
    assert.equal(world.graspCandidate("left", [wx, wy + 3, wz]).id, "wipe1");
  }
});

test("on real arms, where the gripper cannot report what it holds, an early end still throws the pad away", async () => {
  // Sponge in hand: into the waste box.
  const a = rig();
  a.robot.kind = "rua"; // the stand-in keeps moving things; only the harness is told it cannot ask what is held
  await startAndConsent(a);
  await a.until(() => a.task("rough_wipe").status === "active" && a.harness.executing);
  await a.harness.userSaid({ text: "that's enough, finish" });
  await a.until(() => a.harness.phase === "done");
  assert.equal(a.world.objects.find((object) => object.id === "sponge").in, "wasteBox");
  assert.equal(a.task("right_pick_wipe").status, "pending");
  // Wipe in hand: into the waste box.
  const b = rig();
  b.robot.kind = "rua";
  await startAndConsent(b);
  await b.until(() => b.task("fine_wipe").status === "active" && b.harness.executing);
  await b.harness.userSaid({ text: "that's enough, finish" });
  await b.until(() => b.harness.phase === "done");
  assert.equal(b.world.objects.find((object) => object.id === "wipe1").in, "wasteBox");
  assert.equal(b.world.objects.find((object) => object.id === "sponge").in, "wasteBox");
  assert.equal(b.robot.armsView().right.holding, null);
});

test("PROMPT_FILE: the brief replaces the built-in scene and routine, the harness rules stay", () => {
  const scene = loadScene(null);
  const brief = { text: "LAYOUT\nThe orange box is at [111, 222].\n", source: "2_RUA_Prompt/x.txt", arms: { left: "ze", right: "ran" }, cameras: { left: "left_wrist", mid: "overview", right: "right_wrist" } };
  const prompt = systemPrompt(scene, "zh", brief);
  assert.match(prompt, /The orange box is at \[111, 222\]/);
  assert.match(prompt, /read from the file 2_RUA_Prompt\/x\.txt/);
  assert.match(prompt, /the brief's "ze" arm is "left" here and its "ran" arm is "right"/);
  assert.match(prompt, /overview is camera "mid"/);
  assert.doesNotMatch(prompt, /THE SCENE\n/);
  assert.doesNotMatch(prompt, /Orange sponge box: opening centred/);
  for (const kept of ["HOW YOU ARE CALLED", "DRIVING THE ARMS (RUA)", "Shorthand for strokes", "THE USER'S VOICE", "YOUR ANSWER"]) assert.ok(prompt.includes(kept), kept);
  // Without a brief nothing changes.
  assert.match(systemPrompt(scene, "zh"), /THE SCENE\n/);
  assert.equal(systemPrompt(scene, "zh", { text: "  " }), systemPrompt(scene, "zh"));
});

test("start-up preparation: reconnects the controller, switches motors on, never clears a fault", async () => {
  const cfg = { ruaUrl: "http://rua.test", ruaRobot: "", ruaToken: "", ruaArms: { left: "ze", right: "ran" }, ruaCameras: { left: "left_wrist", mid: "overview", right: "right_wrist" }, ruaPreviewUrl: "http://cam.test", ruaCameraDevices: { left_wrist: "0xA" } };
  const make = ({ phase, modes, selection }) => {
    const state = { phase, modes: { ...modes }, selection: { ...selection }, calls: [], commands: [] };
    const reply = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
    const fetchImpl = async (url, init = {}) => {
      const method = init.method ?? "GET";
      state.calls.push(`${method} ${url}`);
      if (url === "http://rua.test/v1/robots") return reply([{ id: "r1", arms: [{ name: "ze" }, { name: "ran" }], cameras: Object.keys(state.selection).map((name) => ({ name, available: true })) }]);
      if (url === "http://rua.test/v1/robots/r1/controller") return reply({ phase: state.phase });
      if (url === "http://rua.test/v1/robots/r1/controller/reconnect") {
        assert.deepEqual(JSON.parse(init.body), { supported: true });
        state.phase = "online";
        return reply({ phase: "online" });
      }
      if (url === "http://cam.test/devices") return reply({ devices: { "0xA": "USB Camera", "0xB": "USB Camera", "0xD": "Intel RealSense 405" }, selection: state.selection });
      if (url.startsWith("http://cam.test/preview/")) return reply(null, state.selection[url.split("/").pop()] ? 200 : 503);
      if (url === "http://cam.test/video") {
        assert.equal(init.headers.Origin, "http://cam.test");
        const { role, index } = JSON.parse(init.body);
        state.selection[role] = index;
        return reply(null, 204);
      }
      return reply({ detail: "unexpected" }, 404);
    };
    const sdk = {
      connectRobot: async () => ({
        state: async () => ({ arms: Object.entries(state.modes).map(([arm, mode]) => ({ arm, mode })) }),
        connectToRobot: async () => ({}),
        arm: (name) => ({
          enable: async () => {
            state.commands.push(`enable ${name}`);
            state.modes[name] = "holding";
          },
          disable: async () => {
            state.commands.push(`disable ${name}`);
            state.modes[name] = "disabled";
          },
          clear_fault: async () => state.commands.push(`clear_fault ${name}`),
        }),
        close() {},
      }),
    };
    return { state, fetchImpl, sdk };
  };

  // Controller offline, both arms off, the left wrist camera lost: all three are put right.
  const a = make({ phase: "offline", modes: { ze: "disabled", ran: "disabled" }, selection: { overview: "0xD", right_wrist: "0xB" } });
  const lines = [];
  const first = await prepareRobot(cfg, (text) => lines.push(text), { fetchImpl: a.fetchImpl, sdk: a.sdk, serverWaitMs: 100 });
  assert.deepEqual(first, { ok: true, problems: [] });
  assert.ok(a.state.calls.includes("POST http://rua.test/v1/robots/r1/controller/reconnect"));
  assert.equal(a.state.selection.left_wrist, "0xA");
  assert.deepEqual(a.state.commands.sort(), ["enable ran", "enable ze"]);

  // Everything already fine: nothing is sent.
  const b = make({ phase: "online", modes: { ze: "holding", ran: "holding" }, selection: { overview: "0xD", right_wrist: "0xB", left_wrist: "0xA" } });
  assert.equal((await prepareRobot(cfg, () => {}, { fetchImpl: b.fetchImpl, sdk: b.sdk, serverWaitMs: 100 })).ok, true);
  assert.deepEqual(b.state.commands, []);
  assert.ok(b.state.calls.every((call) => call.startsWith("GET ")));

  // A faulted arm is reported and left alone.
  const c = make({ phase: "online", modes: { ze: "faulted", ran: "holding" }, selection: { overview: "0xD", right_wrist: "0xB", left_wrist: "0xA" } });
  const third = await prepareRobot(cfg, () => {}, { fetchImpl: c.fetchImpl, sdk: c.sdk, serverWaitMs: 100, settleMs: 50 });
  assert.equal(third.ok, false);
  assert.match(third.problems.join(" "), /ze is faulted/);
  assert.deepEqual(c.state.commands, []);

  // Motors off: both arms are switched off, and nothing else is sent.
  const d = make({ phase: "online", modes: { ze: "holding", ran: "holding" }, selection: { overview: "0xD", right_wrist: "0xB", left_wrist: "0xA" } });
  assert.deepEqual(await releaseArms(cfg, () => {}, { fetchImpl: d.fetchImpl, sdk: d.sdk }), { ok: true, problems: [] });
  assert.deepEqual(d.state.commands, ["disable ran", "disable ze"]);
  assert.deepEqual(d.state.modes, { ze: "disabled", ran: "disabled" });

  // An arm that cannot get back to its rest pose stays powered, and that is reported, not hidden. Asking for
  // "immediately" cuts it where it is.
  const e = make({ phase: "online", modes: { ze: "holding", ran: "holding" }, selection: { overview: "0xD", right_wrist: "0xB", left_wrist: "0xA" } });
  const refusing = { connectRobot: async () => { const c = await e.sdk.connectRobot(); const arm = c.arm; return { ...c, arm: (name) => ({ ...arm(name), disable: async (options) => (name === "ran" && !options?.immediately ? { status: "refused", reason: "arm_busy", detail: "The arm did not return home, so it is still powered" } : arm(name).disable()) }) }; } };
  const kept = await releaseArms(cfg, () => {}, { fetchImpl: e.fetchImpl, sdk: refusing });
  assert.equal(kept.ok, false);
  assert.match(kept.problems.join(" "), /ran is still powered: The arm did not return home/);
  assert.equal(e.state.modes.ran, "holding");
  assert.deepEqual(await releaseArms(cfg, () => {}, { fetchImpl: e.fetchImpl, sdk: refusing, immediately: true }), { ok: true, problems: [] });
  assert.equal(e.state.modes.ran, "disabled");
});

test("a single request outside the routine: runs as one subtask, then the loop is free again", async () => {
  const r = rig();
  let done = null;
  r.harness.on("task_done", (payload) => (done = payload));
  const before = r.robot.armsView().right.gripper;
  r.harness.userSaid({ text: "close the right gripper", src: "typed" });
  await r.until(() => r.harness.phase === "done");
  assert.equal(r.harness.free, "close the right gripper");
  assert.deepEqual(r.harness.tasks.map((task) => [task.id, task.status]), [["free", "done"]]);
  assert.equal(done.task, "close the right gripper");
  assert.equal(before, 0.5);
  assert.ok(r.robot.armsView().right.gripper < 0.1, "the right gripper closed");
  assert.equal(r.harness.settings.consent, false, "a single request never counts as consent");
  assert.equal(r.events.some((event) => event.name === "consent_needed"), false);

  // Going home is the scene's parking position, for both arms.
  r.harness.userSaid({ text: "go home", src: "typed" });
  await r.until(() => r.harness.phase === "done" && r.harness.free === "go home");
  assert.deepEqual(r.robot.armsView().left.pos.map(Math.round), r.scene.park.left);
  assert.deepEqual(r.robot.armsView().right.pos.map(Math.round), r.scene.park.right);

  // The routine still starts afterwards, from its own subtask list.
  r.harness.userSaid({ text: "Please clean me up" });
  await r.until(() => r.events.some((event) => event.name === "consent_needed"));
  assert.equal(r.harness.free, null);
  assert.equal(r.harness.tasks.length, 11);
  await r.harness.reset();
});

test("a single request: a stop halts it, and \"that's enough\" ends it without parking", async () => {
  const slow = {
    name: "slow",
    thinking: false,
    abandon: () => false,
    inner: new ScriptedPlanner({ scene: loadScene(null), thinkMs: 2 }),
    async think({ meta }) {
      if (meta.subtask.id === "free" && meta.phase === "running" && !meta.mid) return { id: "s", callId: "c", args: { action: "wait", wait_seconds: 5, subtask: "continue", memo: "holding" }, text: "", ms: 1, usage: null };
      return this.inner.think({ meta });
    },
  };
  const r = rig({ planner: slow });
  r.harness.userSaid({ text: "open the left gripper", src: "typed" });
  await r.until(() => r.harness.phase === "running" && r.harness.task.id === "free");
  await r.harness.emergencyStop("reflex");
  assert.equal(r.harness.phase, "paused");
  r.harness.userSaid({ text: "that's enough" });
  await r.until(() => r.harness.phase === "done");
  assert.equal(r.harness.tasks[0].status, "done");
  await r.harness.reset();
});

test("fixed flow: six steps and park with no question and no check; back-and-forth keeps the pad on the surface", async () => {
  const r = rig({ flow: "fixed" });
  assert.deepEqual(
    r.harness.tasks.map((task) => task.id),
    ["left_supply_sponge", "right_pick_sponge", "rough_wipe", "right_discard_sponge", "left_supply_wipe", "right_pick_wipe", "fine_wipe", "right_discard_wipe", "park"],
  );
  assert.equal(r.harness.settings.consent, true);
  r.harness.userSaid({ text: "Please clean me up" });
  await r.until(() => r.harness.phase === "done", 20000);
  assert.ok(!r.events.some((event) => event.name === "consent_needed"));
  assert.ok(r.harness.tasks.every((task) => task.status === "done"));
  assert.equal(r.harness.round, 1);

  // from_y -> to_y -> from_y twice: in, four passes at the contact depth, out at the start end.
  const g = { x: r.scene.model.cleftX - r.scene.wipes.reach, a: r.scene.model.cleftStartY, b: r.scene.model.cleftEndY };
  const { job } = expandWipe(r.scene, { contact_x: g.x, from_y: g.a, to_y: g.b, round_trips: 2 }, "normal");
  const points = job.steps.map((step) => step.arms.right.goal.position_mm);
  assert.match(job.purpose, /2 back-and-forth passes/);
  assert.deepEqual(points[0], [g.x - 40, g.a, r.scene.model.cleftZ]);
  assert.deepEqual(points.at(-1), [g.x - 40, g.a, r.scene.model.cleftZ]);
  assert.ok(points.slice(1, -1).every((point) => point[0] === g.x), "the pad stays at the contact depth between in and out");
  assert.equal(points.slice(1, -1).filter((point) => point[1] === g.b).length, 2);
});

test("prompt flow: no step list, one subtask for the whole brief with room for many steps, then the arm is put away", () => {
  const r = rig({ flow: "prompt" });
  assert.deepEqual(r.harness.tasks.map((task) => task.id), ["routine", "park"]);
  assert.equal(r.harness.settings.consent, true);
  assert.ok(r.harness.tasks[0].maxSteps >= 60);
  assert.match(r.harness.tasks[0].instruction, /Carry out the task in the brief/);
});
