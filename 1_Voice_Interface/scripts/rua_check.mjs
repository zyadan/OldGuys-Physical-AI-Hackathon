// Pre-flight check against a real Hebbian RUA server. It makes the same calls the harness makes, in the same
// order, and moves nothing.
//
//   node scripts/rua_check.mjs              arms, arm names, cameras, one observation, one frame per camera
//   node scripts/rua_check.mjs --preview    also ask RUA whether the poses of the routine are reachable (no motion)
//   node scripts/rua_check.mjs --stop       also send a stop to both arms, to test the emergency-stop path
//
// Settings come from .env, the same as the app: RUA_API_URL, RUA_ARM_LEFT, RUA_ARM_RIGHT,
// RUA_CAM_LEFT, RUA_CAM_MID, RUA_CAM_RIGHT.
import { cleftGeometry, spongeSupply, wipePositions } from "../server/harness/geometry.js";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectRobot, createRuaHttpClient } from "hebbian-rua";

import { ROOT, loadConfig } from "../server/config.js";
import { RuaBackend, resolveArmNames } from "../server/harness/rua_backend.js";
import { World, loadScene } from "../server/harness/world.js";

const flags = new Set(process.argv.slice(2));
const cfg = loadConfig();
const scene = loadScene(cfg.scenePath);
let problems = 0;
const ok = (text) => console.log(`  ok    ${text}`);
const bad = (text) => {
  problems += 1;
  console.log(`  FIX   ${text}`);
};
const mm = (position) => (Array.isArray(position) ? `[${position.map((value) => Math.round(value * 1000)).join(", ")}] mm` : "no tool position");

console.log(`\nRUA server   ${cfg.ruaUrl}`);
console.log(`arm names    left = "${cfg.ruaArms.left}" (helper, brings the sponge), right = "${cfg.ruaArms.right}" (wipes)`);
console.log(`cameras      left = "${cfg.ruaCameras.left}", mid = "${cfg.ruaCameras.mid}", right = "${cfg.ruaCameras.right}"\n`);

// 1. Can we reach it, and what does it have?
console.log("1. Connection and arms");
let connection;
try {
  connection = await connectRobot(cfg.ruaUrl, { ...(cfg.ruaRobot ? { robot: cfg.ruaRobot } : {}), ...(cfg.ruaToken ? { bearerToken: cfg.ruaToken } : {}) });
} catch (error) {
  bad(`cannot reach a RUA server at ${cfg.ruaUrl}: ${error.message}`);
  console.log("        Is the 0.2.7 server running (./so101/rua027.sh station start)? Is RUA_API_URL right?");
  console.log("        If the server has more than one robot, set RUA_ROBOT to the one that holds both arms.\n");
  process.exit(1);
}
const state = await connection.state();
const onServer = state.arms.map((arm) => arm.arm);
for (const arm of state.arms) {
  console.log(`        ${String(arm.arm).padEnd(8)} mode=${String(arm.mode).padEnd(9)} tool=${mm(arm.tool?.position)}  gripper=${typeof arm.gripper_opening === "number" ? arm.gripper_opening.toFixed(2) : "n/a"}${arm.fault ? `  FAULT: ${arm.fault}` : ""}`);
}
let names = null;
try {
  names = resolveArmNames(cfg.ruaArms, onServer);
  ok(`left is "${names.left}", right is "${names.right}"`);
} catch (error) {
  bad(error.message);
}
for (const arm of state.arms) {
  if (arm.mode === "disabled") console.log(`  note  "${arm.arm}" has its motors off. Enable both arms in the RUA viewer before a run.`);
  else if (arm.mode !== "holding" && arm.mode !== "moving") bad(`"${arm.arm}" is in mode ${arm.mode}; recover it in the RUA viewer first`);
}

// 2. Cameras
console.log("\n2. Cameras");
try {
  const http = createRuaHttpClient({ serverUrl: connection.baseUrl?.() ?? cfg.ruaUrl, ...(cfg.ruaToken ? { bearerToken: cfg.ruaToken } : {}) });
  const cameras = await http.cameraNames();
  console.log(`        streaming on the server: ${cameras.join(", ") || "(none)"}`);
  for (const [slot, name] of Object.entries(cfg.ruaCameras)) {
    if (!name) bad(`RUA_CAM_${slot.toUpperCase()} is not set, so the planner gets no ${slot} image`);
    else if (!cameras.includes(name)) bad(`RUA_CAM_${slot.toUpperCase()}=${name} is not streaming`);
    else ok(`${slot} camera is "${name}"`);
  }
} catch (error) {
  bad(`could not list cameras: ${error.message}`);
}
connection.close?.();
if (!names) {
  console.log(`\n${problems} thing(s) to fix before the harness can run.\n`);
  process.exit(1);
}

// 3. The harness's own back end: one observation, exactly as a step would make it.
console.log("\n3. One observation through the harness back end");
const robot = new RuaBackend({ url: cfg.ruaUrl, robot: cfg.ruaRobot, token: cfg.ruaToken, cameras: cfg.ruaCameras, arms: cfg.ruaArms, scene, world: new World(scene) });
try {
  const observed = await robot.observe();
  ok(`state text, ${observed.text.length} characters. It starts:`);
  console.log(observed.text.split("\n").slice(0, 14).map((line) => `        ${line}`).join("\n"));
  const dir = path.join(ROOT, "out", "rua_check");
  mkdirSync(dir, { recursive: true });
  for (const slot of ["left", "mid", "right"]) {
    if (!observed.images[slot]) {
      if (cfg.ruaCameras[slot]) bad(`no frame came back for the ${slot} camera`);
      continue;
    }
    const file = path.join(dir, `${slot}.jpg`);
    writeFileSync(file, Buffer.from(observed.images[slot], "base64"));
    ok(`${slot} frame saved to ${file}. Open it and confirm it is the ${slot === "mid" ? "overview" : `${slot} wrist`} view.`);
  }
  const view = robot.armsView();
  console.log(`        as the page will show them: left at [${view.left.pos}] mm, right at [${view.right.pos}] mm`);
  console.log(`        scene.json expects the parked arms near: left [${scene.park.left}], right [${scene.park.right}]`);
} catch (error) {
  bad(`observe failed: ${error?.message ?? error}`);
}

// 4. Reachability of the routine's poses, without moving.
if (flags.has("--preview")) {
  console.log("\n4. Pose previews (RUA answers whether each pose can be reached; nothing moves)");
  const m = scene.model;
  const box = scene.tray;
  const waste = scene.wasteBox;
  const sponge = spongeSupply(scene);
  // The right arm drops things over the part of the waste box nearest to it.
  const drop = [waste.center[0], waste.center[1] + waste.size[1] / 4, 120];
  const down = { approach: "down", jaw_yaw_degrees: 0 };
  // The cleft runs left to right. The pad meets it from the front (side-lying) or from above (face down).
  const g = cleftGeometry(scene);
  const touching = g.orientation;
  const how = g.prone ? "gripper down" : "gripper forward";
  const wipes = wipePositions(scene);
  const checks = [
    ["left", "park", scene.park.left, down],
    ["left", "the sponge at the supplies", sponge, down],
    ["left", "first wipe at the supplies", wipes[0], down],
    ["left", "last wipe at the supplies", wipes.at(-1), down],
    ["left", "over the tray", [box.center[0], box.center[1], 110], down],
    ["left", "setting down in the tray", [box.center[0], box.center[1], box.height + 8], down],
    ["right", "park", scene.park.right, down],
    ["right", "over the tray", [box.center[0], box.center[1], 110], down],
    ["right", "sponge height in the tray", [box.center[0], box.center[1], scene.sponge.size[2]], down],
    ["right", "wipe height in the tray", [box.center[0], box.center[1], scene.wipes.top], down],
    ["right", "over the waste box, near part", drop, down],
    ["right", "over the waste box, centre", [waste.center[0], waste.center[1], 120], down],
    ["right", `hover at the cleft, ${how}`, g.hover(scene.sponge.reach), touching],
    ["right", `sponge contact, start end, ${how}`, g.point(g.contact(scene.sponge.reach), g.startY), touching],
    ["right", `sponge contact, far end, ${how}`, g.point(g.contact(scene.sponge.reach), g.endY), touching],
    ["right", `wipe contact, start end, ${how}`, g.point(g.contact(scene.wipes.reach), g.startY), touching],
    ["right", `wipe contact, far end, ${how}`, g.point(g.contact(scene.wipes.reach), g.endY), touching],
  ];
  for (const [arm, label, position, orientation] of checks) {
    try {
      const result = await robot.previewPose({ arm, poses: [{ pose: { position_mm: position, orientation } }] });
      console.log(`  ${result.ok ? "ok   " : "FIX  "} ${arm.padEnd(5)} ${label.padEnd(44)} [${position}]`);
      console.log(`        ${result.text.replace(/\s+/g, " ").slice(0, 300)}`);
      if (!result.ok) problems += 1;
    } catch (error) {
      bad(`${arm} ${label}: ${error?.message ?? error}`);
    }
  }
  console.log("        Read each answer: a pose that comes back limited or out of tolerance needs the layout or the approach changed.");
}

// 5. The emergency-stop path.
if (flags.has("--stop")) {
  console.log("\n5. Stop request to both arms");
  const startedAt = performance.now();
  try {
    await robot.stop();
    ok(`stop acknowledged in ${Math.round(performance.now() - startedAt)} ms. After a stop the arms hold; nothing else changes.`);
  } catch (error) {
    bad(`stop failed: ${error?.message ?? error}`);
  }
}

console.log(problems ? `\n${problems} thing(s) to fix.\n` : "\nAll checks passed. Nothing was moved.\n");
process.exit(problems ? 1 : 0);
