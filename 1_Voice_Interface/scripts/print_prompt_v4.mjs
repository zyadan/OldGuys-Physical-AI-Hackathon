// The Markdown contains the two V4 briefs in a reference frame.
// Keep its procedure, reports and stop rules. Render geometric instructions in
// the station frame used by the active scene, including the contact depths.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, loadConfig } from "../server/config.js";
import { cleftGeometry, spongeSupply, wipePositions } from "../server/harness/geometry.js";
import { loadScene } from "../server/harness/world.js";

const cfg = loadConfig();
const markdown = readFileSync(path.join(ROOT, "../cleaning_task_prompt_v4.md"), "utf8").replaceAll("\r\n", "\n");
const blocks = [...markdown.matchAll(/^```text\n([\s\S]*?)^```$/gm)].map((match) => match[1]);
const point = (p) => `[${p.map(Math.round).join(", ")}]`;

function render(scene) {
  const g = cleftGeometry(scene);
  const { sponge, wipes, tray, wasteBox, park } = scene;
  const original = blocks.find((block) => block.includes(g.prone ? "posed as a person lying face down" : "posed as a person lying on their side"));
  if (!original || !original.includes("THE SIX STEPS") || !original.includes("REPORT 4:")) throw new Error(`Missing V4 brief for ${g.pose}`);
  const [intro, body] = original.split("\nLAYOUT\n");
  const [, steps] = body.split("\nTHE SIX STEPS\n");
  const [routine, after] = steps.split("\nWIPING\n");
  const [, reports] = after.split("\nREPORTS\n");
  if (!reports || tray.color !== "orange" || wasteBox.color !== "blue") throw new Error("Review V4 tray colours and Markdown sections");
  const camera = cfg.ruaCameras;
  const arms = cfg.ruaArms;
  const names = intro
    .replace('"left" arm:', `"${arms.left}" arm (left):`)
    .replace('"right" arm:', `"${arms.right}" arm (right):`)
    .replace("<<LEFT_WRIST_CAM>>", camera.left || scene.cameras.left)
    .replace("<<RIGHT_WRIST_CAM>>", camera.right || scene.cameras.right)
    .replace("<<OVERVIEW_CAM>>", camera.mid || scene.cameras.mid)
    .replace("fixed between the two arm bases and looking down and forward over the table at the tray, the waste box, the model and the right gripper", "a fixed RealSense D405 aimed at the printed model and the contact area. Use the wrist cameras for supplies and bins outside its field of view")
    .replace("Use the measured positions", "Use the estimated positions")
    .replace(/Begin with step 1.*\n/, "Begin only on an explicit start request. Verify both grippers are empty and open, both arms parked, both supplies visible on the left and the tray and waste box empty. If the setup differs, hold and report it.\n");
  const corner = (box) => `centred at ${point(box.center)}, about ${box.size[0]} mm along X by ${box.size[1]} mm along Y and ${box.height} mm tall`;
  const reachDelta = sponge.reach - wipes.reach;
  return `${names}LAYOUT
World frame: +X forward, +Y left, +Z up, table top Z = 0. The origin is at the base of the right arm. Positions in millimetres are estimates from photos and may be off by 30 mm. Check them against the current setup.
- Arm bases: left ${point(scene.bases.left)}, right ${point(scene.bases.right)}.
- Supplies to the left of the left arm: sponge top centre ${point(spongeSupply(scene))}, one white wet wipe top centre ${point(wipePositions(scene)[0])}.
- Orange tray between the two arms: ${corner(tray)}. Hand over only fresh supplies at its centre.
- Blue waste box to the right of the right arm: ${corner(wasteBox)}. Drop used pads inside the opening.
- Model: ${g.prone ? "face down, cleft on top" : "lying on its side, cleft on the face toward the arms"}. Surface at ${g.axis} = ${g.surface}. The groove runs at ${g.lineAxis} = ${g.line} from Y = ${g.startY} to Y = ${g.endY}.
- Hover point ${g.prone ? "above" : "in front of"} the cleft: ${point(g.hover(sponge.reach))}, gripper pointing ${g.orientation.approach}. Keep this orientation at contact.
- Parking positions: left gripper at ${point(park.left)}, right gripper at ${point(park.right)}.

THE SIX STEPS
${routine}
WIPING
The arms have no force sensing. Find contact from results and fresh wrist and overview images.
- Sponge reach ${sponge.reach} mm and wet wipe reach ${wipes.reach} mm give expected contact at ${g.axis} = ${g.contact(sponge.reach)} and ${g.axis} = ${g.contact(wipes.reach)}, respectively.
- At Y = ${g.startY}, approach to 10 mm short of expected contact, then in steps of at most 5 mm. Stop advancing at visible contact or compression. If motion stops short, back off about 6 mm and use that depth. Never push further to press harder.
- Expect wet wipe contact at the sponge contact ${g.axis} ${g.prone ? "minus" : "plus"} ${reachDelta} mm. Approach in small steps all the same.
- Keep ${g.lineAxis} = ${g.line} and the contact depth constant along the groove. Chain moves no more than 50 mm apart in Y.
- Sponge (step 2): one stroke from Y = ${g.startY} to Y = ${g.endY}. No return along the surface.
- Wet wipe (step 5): back and forth 3 times, Y = ${g.startY} to Y = ${g.endY} and back each time. Make 6 passes in all, without lifting off in between.
- Approach straight ${g.prone ? "down" : "in"} at the start end. After the last pass pull straight ${g.prone ? "up" : "back"} about 40 mm before moving anywhere else.
- Only the pad may touch the model. Without a pad in the gripper, stay at least 30 mm from its surface.

REPORTS
${reports}`;
}

for (const name of ["scene.json", "scene_prone.json"]) {
  const scene = loadScene(path.join(ROOT, "config", name));
  const file = path.join(ROOT, "../2_RUA_Prompt", `viewer_prompt_v4_${scene.model.pose}_en.txt`);
  const text = render(scene);
  if (process.argv.includes("--check")) {
    if (readFileSync(file, "utf8") !== text) throw new Error(`Regenerate ${file}`);
  } else writeFileSync(file, text);
  console.log(`${file}: ${text.length} characters`);
}
