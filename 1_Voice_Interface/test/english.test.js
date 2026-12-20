import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadConfig } from "../server/config.js";
import { Orchestrator } from "../server/orchestrator.js";
import { livePersona, liveGreeting } from "../server/prompts.js";
import { Harness } from "../server/harness/harness.js";
import { sidePrompt, systemPrompt } from "../server/harness/prompts.js";
import { ScriptedPlanner } from "../server/harness/scripted.js";
import { StandInRobot } from "../server/harness/standin.js";
import { loadScene, World } from "../server/harness/world.js";
import { englishDetail, englishInput, englishReply } from "../web/english.js";

const han = /\p{Script=Han}/u;
const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");

test("both console modes use English and share the camera row above the view tabs", () => {
  const html = read("../web/index.html");
  const css = read("../web/style.css");
  const app = read("../web/app.js");
  assert.doesNotMatch(html + css + app, han);
  assert.doesNotMatch(html + css + app, /id="lang"|#lang\b|\$\("lang"\)|zh-CN/);
  assert.match(html, /class="cams"[\s\S]*id="view-tabs"[\s\S]*id="arms3d"/);
  assert.doesNotMatch(css, /\.cams\s*\{[^}]*\border\s*:/);
  for (const object of ["recognizer", "utterance"]) assert.ok(app.includes(object + '.lang = "en-US"'));
  const cfg = loadConfig({ control: "harness" });
  assert.equal(cfg.voiceLang, "en");
  assert.match(livePersona(cfg.voiceLang), /only in English/);
  assert.match(liveGreeting(cfg.voiceLang), /in English/);
  assert.match(systemPrompt(loadScene(null)), /English only/);
  assert.match(sidePrompt(), /English only/);
});

test("localized errors keep the English context and codes without guessing an unknown fault", () => {
  assert.equal(englishDetail("RUA hi: 碰撞保护 (E42)"), "RUA hi: Collision protection (E42)");
  assert.equal(englishDetail("ze: 连接超时"), "ze: Connection timed out");
  assert.equal(englishDetail("ze: 未触发碰撞保护"), "ze: [detail unavailable in English]");
  assert.equal(englishDetail("Motor fault, joint 3"), "Motor fault, joint 3");
  assert.doesNotMatch(englishReply("无法继续。"), han);
  assert.doesNotMatch(englishInput("请先等一下"), han);
});

test("a Chinese request and a stop still work without changing feedback or speech language", async () => {
  const planner = new ScriptedPlanner({ scene: loadScene(null), thinkMs: 1 });
  const { args } = await planner.think({ meta: { mid: true, voice: [{ text: "轻一点" }] } });
  assert.equal(args.pressure, "gentle");
  assert.match(args.say, /gentler/);
  const events = [];
  const exec = new EventEmitter();
  let paused;
  exec.isActive = () => true;
  exec.pause = async (reason) => { paused = reason; return { stopMs: 2 }; };
  const hub = { ui: (event) => events.push(event), liveSend: (event) => events.push(event) };
  const orch = new Orchestrator({ cfg: { control: "harness" }, robot: new EventEmitter(), exec, hub });
  orch.onTyped("停");
  assert.equal(paused, "reflex");
  assert.ok(events.some((m) => m.t === "say" && m.text === "Okay, holding still."));
  hub.liveConnected = true;
  orch.say("相机离线");
  assert.equal(events.at(-2).content, "Camera offline");
});

for (const [failure, reason] of [["observe", /arm positions/], ["think", /planner/], ["runJob", /motion/]]) {
  test("V4 gives one English update on a mid-run " + failure + " exception", { timeout: 5000 }, async () => {
    const scene = loadScene("config/scene.json");
    const world = new World(scene);
    const robot = new StandInRobot({ scene, world, speed: 80 });
    const model = new ScriptedPlanner({ scene, thinkMs: 1 });
    const device = failure === "think" ? model : robot;
    const original = device[failure].bind(device);
    const harness = new Harness({ scene, world, robot, model, images: "none" });
    device[failure] = async (...args) => {
      if (harness.phase === "running") throw new Error("连接超时");
      return original(...args);
    };
    const spoken = [];
    harness.on("say", (line) => spoken.push(line));
    const paused = once(harness, "paused");
    assert.equal(await harness.userSaid({ text: "开始清洁" }), "");
    await paused;
    assert.equal(harness.phase, "paused");
    assert.equal(harness.pausedBy, "error");
    assert.equal(spoken.length, 1);
    assert.match(spoken[0], reason);
    assert.doesNotMatch(spoken[0], han);
  });
}
