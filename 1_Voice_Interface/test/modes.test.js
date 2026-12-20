import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";

import { createApp } from "../server/index.js";
import { loadScene, World } from "../server/harness/world.js";
import { StandInRobot } from "../server/harness/standin.js";
import { Harness } from "../server/harness/harness.js";
import { ScriptedPlanner } from "../server/harness/scripted.js";
import { systemPrompt } from "../server/harness/prompts.js";

const config = { host: "127.0.0.1", port: 0, control: "harness", brain: "fake", apiKey: "", promptFile: "", ruaAutoEnable: false, mockSpeed: 80 };
function next(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Missing response: " + predicate)), 8000);
    function onMessage(raw) {
      const message = JSON.parse(raw.toString());
      if (!predicate(message)) return;
      clearTimeout(timeout);
      socket.off("message", onMessage);
      resolve(message);
    }
    socket.on("message", onMessage);
  });
}

test("mode switch: separate sockets, commands, reset, camera and history per backend", async (t) => {
  const calls = [];
  const robot = Object.assign(new EventEmitter(), {
    kind: "rua", frames: () => ({}), armsView: () => ({}),
    observe: async () => calls.push("observe"), runJob: async () => calls.push("job"),
    stop: async () => calls.push("stop"), reset: () => calls.push("reset"),
  });
  const app = await createApp({ ...config, robot: "rua" }, { robot });
  t.after(() => app.close());
  const { port } = await app.listen();
  const root = `http://127.0.0.1:${port}`;
  const json = async (url, method = "GET") => (await fetch(root + url, { method })).json();
  const open = async (prefix) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${prefix}/ws`);
    const hello = await next(ws, (m) => m.t === "hello");
    return { ws, hello };
  };
  const real = await open("");
  const sim = await open("/sim");
  assert.equal(real.hello.info.robot, "rua");
  assert.equal(sim.hello.info.robot, "standin");
  for (const { hello } of [real, sim]) assert.equal(hello.info.lang, "en");
  assert.equal(sim.hello.info.hasKey, false);
  assert.equal(sim.hello.info.canSwitch, true);
  assert.equal(sim.hello.info.flow, "fixed");
  assert.equal(new Set(real.hello.state.tasks.map((task) => task.stage)).size, 6);
  assert.deepEqual(sim.hello.state.tasks.map(t => t.stage), [1, 2, 2, 3, 3]);
  assert.deepEqual(sim.hello.state.world.objects.map(o => o.kind), ["wipe"]);
  assert.deepEqual(Object.keys(sim.hello.frames).sort(), ["left", "mid", "right"]);
  assert.match(systemPrompt(app.harness.scene, "en", app.cfg.brief), /THE SIX STEPS/);
  assert.equal((await json("/sim/api/arms/model")).live, false);
  for (const path of ["prepare", "release"]) assert.equal((await json("/sim/api/robot/" + path, "POST")).simulated, true);
  const switchMode = (tab) => {
    const result = next(tab.ws, (m) => m.t.startsWith("mode_"));
    tab.ws.send(JSON.stringify({ t: "switch_mode" }));
    return result;
  };
  assert.equal((await switchMode(real)).mode, "sim");
  const done = next(sim.ws, (m) => m.t === "state" && m.state.phase === "done");
  sim.ws.send(JSON.stringify({ t: "text", text: "open left gripper" }));
  assert.equal((await switchMode(sim)).t, "mode_blocked");
  await done;
  assert.equal((await switchMode(sim)).mode, "real");
  assert.equal((await open("")).hello.history.some((m) => m.t === "caption"), false);
  assert.equal((await open("/sim")).hello.history.some((m) => m.t === "caption"), true);
  const reset = next(sim.ws, (m) => m.t === "hello");
  sim.ws.send(JSON.stringify({ t: "reset" }));
  assert.equal((await reset).state.phase, "idle");
  assert.equal((await open("/sim")).hello.history.some((m) => m.t === "caption"), false);
  assert.deepEqual(calls, []);
  assert.equal(app.harness.phase, "idle");
});

test("wet wipe simulation grips the tissue and resumes the unfinished pass after a pain stop", { timeout: 20000 }, async (t) => {
  const app = await createApp({ ...config, robot: "mock", mockSpeed: 35, voice: false, consoleLog: false });
  t.after(() => app.close());
  const { harness, robot, orch } = app;
  let leftGrip, lastY = null, distance = 0, requested = false;
  const { startY, endY } = harness.world.cleft;
  const length = Math.abs(endY - startY);
  harness.on("arms", ({ arms, world }) => {
    if (arms.left.holding) leftGrip = arms.left.gripper;
    if (!world.contact) {
      lastY = null;
      return;
    }
    const y = arms.right.pos[1];
    if (lastY !== null) distance += Math.abs(y - lastY);
    lastY = y;
    if (!requested && distance >= 2.8 * length) {
      requested = true;
      queueMicrotask(() => orch.onTyped("Wait, it hurts"));
    }
  });
  const paused = once(harness, "paused");
  orch.onTyped("Please clean me up");
  await paused;
  const stopped = robot.armsView();
  assert.equal(leftGrip, 0.05);
  assert.equal(stopped.right.holding, "wipe1");
  assert.equal(harness.world.contact, false);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.deepEqual(robot.armsView(), stopped);
  assert.equal(harness.phase, "paused");
  assert.equal(harness.settings.pressure, "gentle");
  const done = once(harness, "done");
  orch.onTyped("Okay, continue");
  await done;
  assert.equal(harness.world.wipePasses, 6);
  assert.ok(Math.abs(distance - 6 * length) < 2, `Unexpected travel: ${distance} mm`);
  assert.equal(harness.world.objects[0].in, "wasteBox");
  for (const arm of Object.values(robot.armsView())) assert.equal(arm.gripper, 0.5);
});

for (const file of ["scene.json", "scene_prone.json"]) {
  test(`V4 ${file}: one sponge stroke, three continuous wipe round trips, four reports and both arms parked`, async () => {
    const scene = loadScene("config/" + file);
    const world = new World(scene);
    const robot = new StandInRobot({ scene, world, speed: 80 });
    const jobs = [];
    const run = robot.runJob.bind(robot);
    robot.runJob = (job) => { jobs.push(job); return run(job); };
    const harness = new Harness({ scene, world, robot, model: new ScriptedPlanner({ scene }), images: "none" });
    const reports = [];
    harness.on("say", (line) => reports.push([harness.task.id, line]));
    const finished = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out at " + harness.task.id)), 20000);
      harness.once("done", () => { clearTimeout(timer); resolve(); });
      harness.once("paused", () => { clearTimeout(timer); reject(new Error("Paused at " + harness.task.id + " " + harness.lastResult)); });
    });
    assert.equal(await harness.userSaid({ text: file === "scene.json" ? "开始清洁" : "Please clean me up" }), "");
    await finished;
    assert.deepEqual(reports.map(([id]) => id), ["left_supply_sponge", "right_discard_sponge", "left_supply_wipe", "park"]);
    assert.match(reports.at(-1)[1], /visible/);
    for (const [, line] of reports) assert.doesNotMatch(line, /\p{Script=Han}/u);
    assert.equal(harness.round, 1);
    assert.equal(harness.settings.wipesTaken, 1);
    assert.equal(harness.settings.wipesUsed, 1);
    assert.ok(world.objects.every((object) => object.in === "wasteBox"));
    for (const side of ["left", "right"]) {
      assert.deepEqual(robot.armsView()[side].pos, scene.park[side]);
      assert.equal(robot.armsView()[side].holding, null);
    }
    const targets = jobs.flatMap((job) => job.steps.flatMap((step) => Object.values(step.arms).map((a) => a.gripper_opening))).filter((n) => n != null);
    assert.ok(targets.includes(0) && targets.includes(0.5));
    assert.ok(targets.every((n) => n === 0 || n === 0.5));
    for (const side of ["left", "right"]) assert.equal(robot.armsView()[side].gripper, 0.5);
    const wipes = jobs.filter((job) => /at contact/.test(job.purpose));
    assert.equal(wipes.length, 2);
    const { startY: a, endY: b } = world.cleft;
    for (const [i, job] of wipes.entries()) {
      const path = job.steps.map((s) => s.arms.right.goal.position_mm).slice(1, -1);
      const depth = world.cleft.contact(i ? scene.wipes.reach : scene.sponge.reach);
      assert.ok(path.every((pos) => world.cleft.coordOf(pos) === depth));
      assert.deepEqual(path.map((p) => p[1]).filter((y) => y === a || y === b), i ? [a, b, a, b, a, b, a] : [a, b]);
    }
  });
}

test("OpenAI settings update both planner sessions in one idle mode without sending motion", async (t) => {
  const sessions = [];
  const session = (options) => {
    const stub = { name: options.model, options, close() { this.closed = true; } };
    sessions.push(stub);
    return stub;
  };
  const robot = Object.assign(new EventEmitter(), {
    kind: "rua", frames: () => ({}), armsView: () => ({}), toolSpecs: () => ({ run_job: { parameters: {}, description: "test" } }),
  });
  const app = await createApp({ ...config, robot: "rua", brain: "astra", astraModel: "gpt-6.3-astra", astraEffort: "medium", astraQuickEffort: "low" },
    { robot, session, openai: { apiKey: "test-only-marker" } });
  t.after(() => app.close());
  const { port } = await app.listen();
  const root = "http://127.0.0.1:" + port;
  const change = (path, body) => fetch(root + path + "/api/planner", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const current = async (path) => (await fetch(root + path + "/api/config")).json();
  const select = { model: "gpt-5.4-mini", effort: "high" };
  assert.equal((await current("/sim")).planner.local, true);
  assert.equal((await change("", { local: true })).status, 403);
  for (const model of ["other-provider", "constructor", "gpt-made-up"]) {
    assert.equal((await change("", { ...select, model })).status, 400);
  }
  assert.equal((await change("", { ...select, effort: "max" })).status, 400);
  assert.equal((await change("", { model: "gpt-6.3-astra", effort: "none" })).status, 400);
  for (const phase of ["running", "paused"]) {
    app.harness.phase = phase;
    assert.equal((await change("", select)).status, 409);
  }
  app.harness.phase = "idle";
  assert.equal(sessions.length, 2);
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
  await next(ws, (m) => m.t === "hello");
  const update = next(ws, (m) => m.t === "info");
  assert.equal((await change("", select)).status, 200);
  const { info } = await update;
  assert.equal(info.brain, select.model);
  assert.equal(info.effort, select.effort);
  assert.ok(!JSON.stringify(info).includes("test-only-marker"));
  assert.equal(app.harness.quickEffort, null);
  assert.ok(sessions[0].closed && sessions[1].closed);
  assert.equal(sessions.length, 4);
  for (const { options } of sessions.slice(2)) {
    assert.equal(options.model, select.model);
    assert.equal(options.effort, select.effort);
  }
  assert.equal((await current("/sim")).planner.local, true);
  assert.equal((await change("/sim", { model: "gpt-6.3-astra", effort: "max" })).status, 200);
  const sim = await current("/sim");
  assert.equal(sim.brain, "gpt-6.3-astra");
  assert.equal(sim.effort, "max");
  assert.equal(sim.hasKey, true);
  assert.match(sim.prompt, /v4_wipe_only/);
  assert.match(sessions.at(-2).options.instructions, /THE THREE STEPS/);
  for (const { options } of sessions.slice(-2)) assert.doesNotMatch(options.instructions, /sponge|rough wipe|six steps/i);
  assert.equal(sim.robot, "standin");
  assert.equal((await change("/sim", { local: true })).status, 200);
  assert.equal((await current("/sim")).planner.local, true);
  assert.equal((await current("")).brain, select.model);
});

test("simulation without an OpenAI key keeps local rules and refuses paid planner selection", async (t) => {
  const app = await createApp({ ...config, robot: "mock" });
  t.after(() => app.close());
  const { port } = await app.listen();
  const response = await fetch("http://127.0.0.1:" + port + "/sim/api/planner", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.5", effort: "low" }),
  });
  assert.equal(response.status, 503);
  assert.equal(app.brain.name, "scripted (rules)");
});

test("simulation actually transfers one wipe, wipes three round trips and parks, with no other supplies", { timeout: 25000 }, async (t) => {
  const app = await createApp({ ...config, robot: "mock", astraImages: "none" });
  t.after(() => app.close());
  await app.listen();
  const { harness, robot } = app;
  const prompt = systemPrompt(harness.scene, "en", app.cfg.brief);
  const jobs = [], reports = [];
  const run = robot.runJob.bind(robot);
  robot.runJob = (job) => { jobs.push(job); return run(job); };
  harness.on("say", text => reports.push(text));
  const finished = new Promise((resolve, reject) => {
    harness.once("done", resolve);
    harness.once("paused", () => reject(new Error("Paused during " + harness.task.id)));
  });
  await harness.userSaid({ text: "Please clean me up with a wet wipe." });
  await finished;
  assert.equal(reports.length, 2);
  assert.doesNotMatch(JSON.stringify([prompt, reports, jobs, harness.tasks, (await robot.observe()).note]), /sponge|rough wipe|six steps|海绵/i);
  assert.deepEqual(harness.tasks.map(t => t.status), Array(5).fill("done"));
  assert.equal(harness.settings.wipesTaken, 1);
  assert.equal(harness.settings.wipesUsed, 1);
  assert.deepEqual(harness.world.objects.map(o => [o.kind, o.in]), [["wipe", "wasteBox"]]);
  for (const side of ["left", "right"]) {
    assert.deepEqual(robot.armsView()[side].pos, harness.scene.park[side]);
    assert.equal(robot.armsView()[side].gripper, 0.5);
    assert.equal(robot.armsView()[side].holding, null);
  }
  const strokes = jobs.filter(j => /at contact/.test(j.purpose));
  assert.equal(strokes.length, 1);
  const { startY: a, endY: b } = harness.world.cleft;
  const ys = strokes[0].steps.slice(1, -1).map(step => step.arms.right.goal.position_mm[1]);
  assert.deepEqual(ys.filter(y => y === a || y === b), [a, b, a, b, a, b, a]);
});

test("simulation can negotiate voice via its own endpoint with a local fake session", async (t) => {
  const sessions = [];
  const openai = { live: { create: async body => {
    sessions.push(body);
    return { session: { id: "sim-test" }, transport: { sdp: "answer" } };
  } } };
  const app = await createApp({ ...config, robot: "rua", voice: true }, { openai, robot: Object.assign(new EventEmitter(), {
    kind: "rua", frames: () => ({}), armsView: () => ({}),
  }) });
  t.after(() => app.close());
  const { port } = await app.listen();
  const response = await fetch(`http://127.0.0.1:${port}/sim/api/session`, { method: "POST", body: JSON.stringify({ sdp: "offer" }) });
  assert.equal(response.status, 201);
  assert.equal(sessions.length, 1);
  assert.match(sessions[0].session.instructions, /one wet wipe/);
  assert.doesNotMatch(sessions[0].session.instructions, /sponge/i);
  assert.equal(app.harness.phase, "idle");
  assert.equal(app.hub.liveConnected, false);
});
