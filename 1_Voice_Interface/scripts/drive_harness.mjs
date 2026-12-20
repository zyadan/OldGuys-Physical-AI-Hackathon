// Runs the whole cleaning routine through the harness from the command line, with no browser and no sound,
// and prints where the time went. Typed lines stand in for the user's voice at fixed moments.
//
//   node scripts/drive_harness.mjs                 real planner (needs the key in .env), real-time motion
//   node scripts/drive_harness.mjs --brain fake    rule-based planner, no API calls
//   node scripts/drive_harness.mjs --speed 5       motion five times faster (planner time is unchanged)
//   node scripts/drive_harness.mjs --quiet         no interruptions, just the routine
import { createApp } from "../server/index.js";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1] ?? true;
};
const speed = Number(arg("speed", 1));
const brain = arg("brain", undefined);
const quiet = process.argv.includes("--quiet");
const zh = arg("lang", "zh") === "zh";

const app = await createApp({ control: "harness", robot: "mock", ruaAutoEnable: false, port: 0, mockSpeed: speed, utterSettleMs: 300, voiceLang: zh ? "zh" : "en", ...(brain ? { brain } : {}), ...(brain === "fake" ? { apiKey: "" } : {}) });
const { harness, orch, hub } = app;
const t0 = performance.now();
const stamp = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const said = [];
const ui = hub.ui.bind(hub);
hub.ui = (message) => {
  if (message.t === "log") console.log(`${stamp()}  [${message.tag}] ${message.text}`);
  if (message.t === "say") said.push(message.text);
  if (message.t === "metric" && message.kind === "reflex") console.log(`${stamp()}  [metric] reflex stop in ${message.ms} ms`);
  ui(message);
};
const type = (text) => {
  console.log(`${stamp()}  >>> USER: ${text}`);
  orch.onTyped(text);
};
const until = (test, ms = 240000) =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    const timer = setInterval(() => {
      if (test()) {
        clearInterval(timer);
        resolve();
      } else if (performance.now() - started > ms) {
        clearInterval(timer);
        reject(new Error("timed out waiting"));
      }
    }, 20);
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const task = (id) => harness.tasks.find((entry) => entry.id === id);

console.log(`planner: ${harness.model.name}   robot: ${harness.robot.kind}   motion speed x${speed}\n`);
let failed = null;
try {
  type(zh ? "请帮我清洁一下" : "Please clean me up");
  if (harness.scene.flow !== "fixed" && harness.scene.flow !== "prompt") {
    await until(() => harness.uiState().phase === "waiting_consent");
    await sleep(600);
    type(zh ? "可以，开始吧" : "Yes, go ahead");

    if (!quiet) {
      // 1. A request in the middle of a stroke: no stop word, so nothing halts; the loop takes it in.
      await until(() => task("rough_wipe").status === "active" && harness.executing);
      await sleep(900 / speed);
      type(zh ? "轻一点" : "A bit gentler please");

      // 2. A question while the planner is thinking: answered on the side, the thinking is left alone.
      // (With the wipe shorthand the rough wipe can be over in two steps; then this question is asked a little later.)
      await until(() => harness.thinkingAbout === "step" && !harness.executing && harness.steps.filter((step) => step.task === "rough_wipe").length >= 2);
      await sleep(250);
      type(zh ? "还要多久" : "How much longer?");

      // 3. A request that changes the plan while the planner is thinking: mid-turn steering.
      await until(() => task("right_pick_wipe").status === "active" && harness.thinkingAbout === "step");
      await sleep(250);
      type(zh ? "力度可以稍微大一点" : "You can press a little harder");

      // 4. A stop word during the fine wipe: halts without any model, then the planner reads the rest.
      await until(() => task("fine_wipe").status === "active" && harness.executing && harness.world.contact);
      type(zh ? "等一下，有点疼" : "Wait, that hurts a little");
      await until(() => harness.phase === "paused");
      await sleep(3500);
      type(zh ? "好了，可以继续，轻一点" : "Okay, you can continue, gently");
    }
  }
  await until(() => harness.phase === "done" || harness.pausedBy === "failure" || harness.pausedBy === "error", 600000);
} catch (error) {
  failed = error;
}
await sleep(300);

console.log("\n step  subtask               think   exec   ok  steer   in(cached)  out(reason)  purpose / memo");
for (const step of harness.steps) {
  console.log(
    ` ${String(step.n).padStart(3)}   ${step.task.padEnd(20)} ${String(step.thinkMs).padStart(6)} ${String(step.execMs).padStart(6)}   ${step.ok ? "✓" : "✗"}   ${step.steered ? "yes" : "   "}  ${step.tokens ? `${String(step.tokens.in).padStart(5)}(${String(step.tokens.cached).padStart(5)}) ${String(step.tokens.out).padStart(5)}(${String(step.tokens.reasoning).padStart(4)})` : "".padEnd(24)}  ${(step.purpose || step.action).slice(0, 60)} | ${step.memo.slice(0, 90)}`,
  );
}
const think = harness.steps.reduce((sum, step) => sum + step.thinkMs, 0);
const exec = harness.steps.reduce((sum, step) => sum + step.execMs, 0);
const thinks = harness.steps.map((step) => step.thinkMs).sort((a, b) => a - b);
console.log(`\nphase ${harness.phase}${harness.pausedBy ? ` (${harness.pausedBy})` : ""}, verdict ${harness.verdict}, rounds ${harness.round}, residue left ${harness.world.residuePercent()}%`);
console.log(`steps ${harness.steps.length}; planner ${(think / 1000).toFixed(1)} s in total (median ${thinks[Math.floor(thinks.length / 2)]} ms, max ${thinks.at(-1)} ms); motion ${(exec / 1000).toFixed(1)} s; wall ${((performance.now() - t0) / 1000).toFixed(1)} s`);
console.log(`soil by segment, start end first: ${harness.world.soil.map((value) => value.toFixed(2)).join(" ")}`);
console.log(`objects: ${harness.world.objects.map((object) => `${object.id}:${object.heldBy ? `held by ${object.heldBy}` : object.in}`).join(", ")}`);
if (said.length) console.log(`spoken lines:\n${said.map((line) => `  - ${line}`).join("\n")}`);
const framesDir = arg("frames", "");
if (framesDir) {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync(framesDir, { recursive: true });
  for (const [name, data] of Object.entries(harness.robot.frames())) writeFileSync(`${framesDir}/final_${name}.jpg`, Buffer.from(data, "base64"));
}
if (failed) console.log(`\nFAILED: ${failed.message}`);
await app.close();
process.exit(failed || harness.phase !== "done" ? 1 : 0);
