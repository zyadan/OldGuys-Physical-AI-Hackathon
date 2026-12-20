// Writes the two prompt documents in 2_RUA_Prompt from the same code the harness uses, so the documents and
// the running system cannot drift apart:
//
//   cleaning_task_prompt_side.md   the model lies on its side   (config/scene.json)
//   cleaning_task_prompt_prone.md   the model lies face down     (config/scene_prone.json)
//
// Run it again after editing either scene file or the prompts:   node scripts/print_prompt.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";

import { ROOT, loadConfig } from "../server/config.js";
import { boxNames, cleftGeometry } from "../server/harness/geometry.js";
import { firstMessage, followUp, sidePrompt, sideTool, stepTool, suppliesLine, systemPrompt, homeLine } from "../server/harness/prompts.js";
import { contactField } from "../server/harness/shorthand.js";
import { ruaToolSpecs } from "../server/harness/standin.js";
import { buildWorkflow } from "../server/harness/workflow.js";
import { loadScene } from "../server/harness/world.js";
import { STOP_WORDS } from "../server/prompts.js";

const cfg = loadConfig();
const xyz = (p) => `[${p.map((v) => Math.round(v)).join(", ")}]`;

function build({ version, sceneFile }) {
  const scene = loadScene(path.resolve(ROOT, sceneFile));
  const tasks = buildWorkflow(scene);
  const m = scene.model;
  const g = cleftGeometry(scene);
  const prone = g.prone;
  const field = contactField(scene);
  const box = boxNames(scene);
  const capital = (word) => word[0].toUpperCase() + word.slice(1);
  const stepNo = (id) => tasks.findIndex((task) => task.id === id) + 1;
  const pointing = prone ? "down" : "forward";
  const where = prone ? "above" : "in front of";
  const hover = g.hover(scene.sponge.reach);
  const spongeContact = g.contact(scene.sponge.reach);
  const poseZh = prone ? "趴着（两瓣朝上，股沟朝上）" : "侧躺（股沟是一条水平线，在朝向机械臂的那个面上）";

  // The step tool without RUA's long job schema, which is printed separately by RUA itself.
  const toolShort = structuredClone(stepTool(ruaToolSpecs(), scene));
  toolShort.parameters.properties.job = { description: "RUA 0.2.7 run_job 的参数原样嵌在这里（purpose + steps），由 hebbian-rua SDK 的 createRobotToolCatalog 生成，不是手写的" };

  const hoverState = `{"arms":[{"arm":"left","mode":"holding","tool":{"position_mm":${JSON.stringify(scene.park.left)},"approach":[0,0,-1]},"gripper_opening":0.5},{"arm":"right","mode":"holding","tool":{"position_mm":${JSON.stringify(hover)},"approach":${JSON.stringify(g.n)}},"gripper_opening":0.35}]}`;
  const exampleFirst = firstMessage({
    subtask: tasks[3],
    index: 3,
    total: tasks.length,
    round: 1,
    settings: { pressure: "normal", consent: true, wipesTaken: 0, wipesUsed: 0, wipesTotal: scene.wipes.count },
    stateText: hoverState,
    lastResult: "No action was taken.",
    history: `✓ r1 left_supply_sponge: sponge is in the ${box.tray} tray; left arm parked and empty\n✓ r1 right_pick_sponge: right gripper stopped short at 0.35 and lifted the sponge; hovering ${where} the cleft\n✓ r1 ask_consent: the user agreed to begin`,
    voice: [],
    paused: null,
    frames: {},
    cameras: [],
  })[0].content[0].text;

  const pressed = g.point(g.away(spongeContact, -12), g.startY);
  const exampleFollow = followUp({
    callId: "call_abc",
    resultText: '{"phase":{"state":"stopped","failure":{"stage":"execution","step":2,"detail":"Settled 3.0 mm short of the target: the arm is pressing against something"}}, ...}',
    stateText: `{"arms":[ ... right tool at ${JSON.stringify(pressed)}, gripper_opening 0.35 ... ]}`,
    voice: [{ text: "轻一点", src: "voice", reflex: false }],
    paused: null,
    frames: {},
    cameras: [],
  });

  const modelLine = prone
    ? `Model: posed as a person lying face down, forward of the right arm, further forward than the ${box.tray} tray and the ${box.waste} waste box. The cleft is a groove on top of the model, facing up. The top surface there is at about Z = ${m.cleftZ}. The groove is at X = ${m.cleftX} and runs left to right, along Y, from Y = ${g.startY} (the start end) to Y = ${g.endY} (the far end). The peanut butter is smeared along it.`
    : `Model: posed as a person lying on their side, forward of the right arm, further forward than the ${box.tray} tray and the ${box.waste} waste box. The cleft is a horizontal groove on the upright face that points back toward the arms (the -X side). That face is at about X = ${m.cleftX}. The groove is at height Z = ${m.cleftZ} and runs left to right, along Y, from Y = ${g.startY} (the start end) to Y = ${g.endY} (the far end). The peanut butter is smeared along it.`;
  const touchLine = prone
    ? `so the pad first touches the surface when the tool point is that far above it: at about Z = ${g.contact(scene.sponge.reach)} with the sponge and Z = ${g.contact(scene.wipes.reach)} with a wipe.`
    : `so the pad first touches the surface when the tool point is that far short of it: at about X = ${g.contact(scene.sponge.reach)} with the sponge and X = ${g.contact(scene.wipes.reach)} with a wipe.`;
  const findLine = prone
    ? "From the hover point, come down to just above contact, then in steps of 5 mm or less, looking at the right wrist and overview images. Contact is when the pad visibly touches or begins to compress, or when a move stops short of its target. Do not push further to press harder; if a move stopped short, raise the tool about 6 mm before stroking."
    : "From the hover point, advance to just short of contact, then in steps of 5 mm or less, looking at the right wrist and overview images. Contact is when the pad visibly touches or begins to compress, or when a move stops short of its target. Do not push further to press harder; if a move stopped short, back off about 6 mm before stroking.";
  const backOut = prone ? "lift straight up about 40 mm" : "pull straight back about 40 mm";

  const viewerPrompt = `You are operating two SO-101 arms in a care-robot demonstration. The job in this run is to clean peanut butter, which stands in for soil, out of the cleft of a 3D-printed buttocks model: a rough pass with a wet sponge, then fine passes with wet wipes until no peanut butter can be seen. It is a supervised demo on a printed model with people standing close to the table, so calm, slow, predictable motion matters more than speed.

ARMS AND CAMERAS
- "left" arm: the helper. It fetches the sponge, and later each wet wipe, from the supplies on its left and sets it down in the ${box.tray} tray. It touches nothing else.
- "right" arm: takes things out of the ${box.tray} tray, does all the wiping, and throws the used sponge and the used wipes into the ${box.waste} waste box.\nBoth grippers start empty.
- Cameras: <<LEFT_WRIST_CAM>> on the left gripper, <<RIGHT_WRIST_CAM>> on the right gripper, and <<OVERVIEW_CAM>>, fixed between the two arm bases and looking down and forward over the table at the tray, the waste box, the model and the right gripper.
The cameras are not calibrated. Use the images to judge what is where and whether a step worked. Use the measured positions below to decide where to send the arms, and correct them from what you see.

LAYOUT
World frame: +X is forward (away from the operator), +Y is left, +Z is up, the table top is Z = 0, the origin is at the base of the right arm, so the left arm and everything between the arms is at positive Y. Positions are in millimetres, read off photos of the table: they can be 30 mm out, so find each thing in the images before going down to it.
- ${suppliesLine(scene)}
- ${capital(box.tray)} tray, between the two arms: opening centred at ${xyz(scene.tray.center)}, about ${scene.tray.size[0]} mm along X by ${scene.tray.size[1]} mm along Y, ${scene.tray.height} mm tall. It is where the arms hand things over: the left arm sets the sponge or a wipe down at its centre, the right arm takes it out. Nothing that has been used goes back into it.
- ${capital(box.waste)} waste box, to the right of the right arm: opening centred at ${xyz(scene.wasteBox.center)}, about ${scene.wasteBox.size[0]} mm along X by ${scene.wasteBox.size[1]} mm along Y. The used sponge and every used wipe go here and nowhere else; anywhere over the opening will do.
- ${modelLine}
- Hover point ${where} the cleft: about ${xyz(hover)}, gripper pointing ${pointing}.
- Parking positions: left gripper at ${xyz(scene.park.left)}, right gripper at ${xyz(scene.park.right)}.${homeLine(scene)}

ONE ROUND
1. The left arm picks the sponge up from the supplies, carries it over the ${box.tray} tray, lowers it in, opens, lifts clear and returns to its parking position. The pass goes through the tray on purpose: the two grippers collide when they come close, so a hand-to-hand pass in the air is not possible with an object this short.
2. The right arm picks the sponge out of the ${box.tray} tray from above, so that the sponge reaches well past the fingertips: the sponge is what touches the model, never the jaws or the wrist camera. It then goes to the hover point ${where} the cleft with the gripper pointing ${pointing}.
3. Rough clean: the right arm wipes the cleft with the sponge (see WIPING), up to ${scene.limits.roughStrokes} strokes.
4. The right arm carries the sponge over the ${box.waste} waste box, opens above it, and confirms from the wrist camera that the gripper is empty.
5. The left arm picks up the next fresh wet wipe from the supplies and sets it down in the ${box.tray} tray, as in step 1.
6. The right arm picks the wipe out of the ${box.tray} tray, from above, and returns to the hover point.
7. Fine clean: the right arm wipes the cleft with the wipe, 2 to ${scene.limits.fineStrokes} strokes.
8. Check (see CHECKING), with the wipe still in the gripper. If peanut butter is still visible and fewer than ${scene.limits.maxRounds} fine cleans are done: when the wipe still has clean surface, do step 7 again with it; when it is badly soiled (brown over most of its face) and a fresh wipe is left, throw it into the ${box.waste} box and go on from step 5 with the next wipe.
9. When the cleft is clean, or the fine cleans are used up, the right arm carries the wipe over the ${box.waste} box, opens above it, and confirms the gripper is empty. If the wipe clings to a jaw, keep the opening at 50% and give one small sideways shake over the box.

WIPING
The arms have no force sensing, so contact has to be found from results, by eye, and by small steps. The pad meets the surface with the gripper pointing ${pointing}.
- The sponge sticks out about ${scene.sponge.reach} mm beyond the tool point and a wipe about ${scene.wipes.reach} mm, ${touchLine}
- ${findLine}
- The cleft runs left to right. Stroke along it in one direction only, from the start end (Y = ${g.startY}) to the far end (Y = ${g.endY}), keeping ${g.lineAxis} = ${g.line}, as a chain of moves about 50 mm apart in Y so the path stays straight. Then ${backOut}, return to the start end through free air, and stroke again. Never scrub back and forth.

CHECKING
After each fine clean, move the right gripper clear of the overview camera's line of sight, still holding the wipe, then look at the cleft. Peanut butter is tan-brown and slightly glossy against the pale, matte model. Count the cleft as clean when no tan smear or streak can be told apart from the surface. A faint film you cannot distinguish from the surface counts as clean.

HOW TO MOVE
- Move one arm at a time. The arm that is not working stays parked.
- Check every pose you have not used before with preview_pose. If a pose comes back limited, tilt the approach a little rather than force it.
- Approach objects on the table from above in separate stages: over it at Z about 110, down to it, grip, back up. Chain stages that need no look in between into one job, and take a fresh look before every grasp, after every close, and at each contact with the model.
- After closing on something, a jaw that stopped short of fully closed is holding it; a jaw that closed all the way missed.
- Speeds: no more than 20 degrees per second within 100 mm of the model and whenever a pad touches it; no more than 45 elsewhere.
- Keep your plan and the current round and step in task_progress.

WHEN TO STOP
- If a move comes back stopped, superseded or interrupted and you did not send the stop yourself, a person has asked for a pause (there is a voice stop and a stop button). Send no more motion. Call finish with outcome unknown and say which step you were on and what each gripper is holding.
- If a hand or arm of a person appears inside the work area, do not start a new move; watch until it is clear.
- If the same step fails twice, for example two missed grasps, stop there and report what you saw instead of trying a third approach.
- After any fault or protective trip, do not retry.

FINISHING
End with the used sponge and every used wipe in the ${box.waste} box, the ${box.tray} tray empty, both grippers empty and open and both arms at their parking positions, then call finish. Report succeeded only if the last check showed the cleft clean. Say how many rounds and strokes it took, what the final views showed, and anything you could not verify. If residue remains after ${scene.limits.maxRounds} fine cleans, say so plainly and report failed. Describe the result as visible soil removed; make no claim about hygiene.`;

  const layoutZh = `从操作者看，从左到右依次是：备用的海绵和湿巾（在左臂左边）、左臂、**${box.trayZh}（交接框，在两臂之间）**、右臂、**${box.wasteZh}（废弃框，在右臂右边）**。模型在更靠前的位置，在${box.trayZh}和${box.wasteZh}之间。两只夹爪开始时都是空的。`;
  const doc = `# RUA 任务提示词 ${version}：模型${poseZh}

> 本文件由 \`1_Voice_Interface/scripts/print_prompt.mjs\` 生成。**不要直接改这里**：坐标改 \`1_Voice_Interface/${sceneFile}\`，措辞改 \`1_Voice_Interface/server/harness/prompts.js\` 和 \`workflow.js\`，然后重新运行 \`node scripts/print_prompt.mjs\`。
> 坐标为估计值，操作真机前必须重新测量。

布局（示例）：${layoutZh}

流程：左臂取海绵放进${box.trayZh} → 右臂从${box.trayZh}取海绵 → 征得同意 → 海绵粗擦 → 海绵丢进${box.wasteZh} → 左臂取一张湿巾放进${box.trayZh} → 右臂从${box.trayZh}取湿巾 → 湿巾精擦 2 到 ${scene.limits.fineStrokes} 下 → 看图检查（湿巾还在手里）→ 没干净：湿巾还能用就再擦，太脏就丢掉、左臂再送下一张 → 干净了：湿巾丢进${box.wasteZh} → 双臂回位。

两种姿势下，股沟都是**沿左右方向**的一条直线，和机械臂伸出去的方向垂直。


这份文档有两种用法，对应两部分：

- **A 部分**：供 RUA Viewer 的 Agent 模式使用。
- **B 部分**：控制循环每次规划一个动作，运行期间可通过语音调整计划。

---

## A. 贴进 RUA viewer 的整段提示词

用法：RUA viewer → Control mode 选 **Agent** → 两只臂都 Enable → "Arms for this run" 勾选两只臂 → Run options 里勾选三路相机、Reasoning effort 选 **Medium**、模型 GPT-6.3 Astra → 把下面整段贴进 Run a task。

贴之前：把三个 \`<<...>>\` 换成 \`rua camera list\` 列出的相机名；把坐标换成实测值；如果 RUA 里两只臂不叫 \`left\` / \`right\`（比如叫 \`ze\` / \`ran\`），把提示词里的 \`"left"\` 和 \`"right"\` 换成 RUA 里的名字。开始前把海绵和湿巾摆在左臂左边的备用区，两只夹爪都空着。

\`\`\`text
${viewerPrompt}
\`\`\`

---

## B. harness 用的提示词（程序里实际发给 Astra 的内容）

每一步是一次 Responses API 调用（WebSocket 模式），由四块拼成：

| 块 | 内容 | 每步变不变 |
|---|---|---|
| system prompt | 下面 B1。场景、规则、怎么回答 | 不变，所以会命中缓存 |
| 工具 \`step\` | 下面 B3。模型只能用这一个工具回答，里面嵌着 RUA 的 \`run_job\` 参数和擦拭简写 | 不变 |
| user message | 下面 B2/B4。当前子任务卡片 + 机械臂状态 + 上一步结果 + 压缩的历史 + 用户刚说的话 + 三路相机图 | 每步都变 |
| 上一步的响应 | 同一个子任务内用 \`previous_response_id\` 接着上一步，只发新增内容 | 换子任务时清空 |

### B1. system prompt

\`\`\`text
${systemPrompt(scene, cfg.voiceLang)}
\`\`\`

### B2. 子任务卡片（harness 按顺序一张一张发）

| # | id | 界面上的名字 | 给模型的指令 | 完成条件 |
|---|---|---|---|---|
${tasks.map((task, i) => `| ${i + 1} | \`${task.id}\` | ${task.title} | ${task.instruction} | ${task.doneWhen} |`).join("\n")}

第 ${stepNo("check")} 步检查的时候湿巾还夹在右爪里，模型除了 \`clean\` 还要给出 \`next\`：\n\n- 擦干净了，或者精擦已经做满 ${scene.limits.maxRounds} 次：去第 ${stepNo("right_discard_wipe")} 步丢湿巾，然后回位。\n- 没擦干净，\`next: same_wipe\`（湿巾还有干净的面）：回到第 ${stepNo("fine_wipe")} 步，用手里这张再擦。\n- 没擦干净，\`next: new_wipe\`（湿巾大半已经发棕）：先去第 ${stepNo("right_discard_wipe")} 步丢掉，再回到第 ${stepNo("left_supply_wipe")} 步，左臂送下一张。备用的湿巾用完了，程序会改成继续用手里这张。\n\n海绵只用一次，粗擦完就丢进${box.wasteZh}，不再回去用海绵。

### B3. 模型回答用的唯一工具 \`step\`

\`action: "wipe"\` 是擦拭简写：模型只给接触深度 \`${field}\`、起点 \`from_y\`、终点 \`to_y\`（可选几下、速度），程序把它展开成一段普通的 RUA job：在离表面 40 mm 处移到起点 → 直着${prone ? "下降" : "前进"}到接触深度 → 沿 Y 分段走到终点 → 直着${prone ? "抬起" : "退出"} 40 mm。

\`\`\`json
${JSON.stringify(toolShort, null, 2)}
\`\`\`

### B4. user message 的样子

每个子任务的第一步（带完整信息；第一次没有历史时 HISTORY 写 \`nothing has happened yet\`，没有语音时写 \`VOICE: none.\`）：

\`\`\`text
${exampleFirst}
[后面跟三张相机图：left / mid / right]
\`\`\`

同一个子任务的后续步骤（接着上一步的响应，只发新东西）：

\`\`\`text
[function_call_output] ${exampleFollow[0].output}

${exampleFollow[1].content[0].text}
[后面跟三张相机图]
\`\`\`

### B5. 机器人正忙（在动，或 Astra 正在想下一步）的时候用户说话：单独的小提示词

走另一条连接、用下面这段很短的提示词，约 1.3–1.4 秒出结果：立刻回答用户，并判断这句话要不要改变眼下的事。要改：正在动就停；正在想（还没执行）就丢掉那次决定，把这句话加进输入重新问一次。不用改：活儿照常进行，这句话随下一步交给 Astra。在这句话判断完之前，不会执行任何新动作。

\`\`\`text
${sidePrompt(cfg.voiceLang)}
\`\`\`

\`\`\`json
${JSON.stringify(sideTool(), null, 2)}
\`\`\`

### B6. 急停词（不经过任何模型）

清单在 \`1_Voice_Interface/config/stop_words.json\`，可以直接改：

- 中文：${STOP_WORDS.zh.join("、")}
- 英文：${STOP_WORDS.en.join(", ")}

急停之后，如果擦拭头当时贴着模型，程序会自动让右臂${prone ? "直着向上抬" : "沿 −X 直着退"} 50 mm。

---

## 上真机前要改的数（\`1_Voice_Interface/${sceneFile}\`）

| 字段 | 现在的值（估的） | 怎么量 |
|---|---|---|
| \`bases\` | left ${xyz(scene.bases.left)}，right ${xyz(scene.bases.right)} | 和 RUA 里配的 \`base_poses\` 保持一致 |
| \`park\` | left ${xyz(scene.park.left)}，right ${xyz(scene.park.right)} | 不挡中间相机、不在桌子中间的位置 |
| \`tray.center\` / \`size\` / \`height\` | ${xyz(scene.tray.center)} / ${xyz(scene.tray.size)} / ${scene.tray.height} | ${box.trayZh}（交接框，在两臂之间）开口中心、沿 X 和沿 Y 的尺寸、高度。两只臂都要够得着，用 \`preview_pose\` 各试一次。右臂伸到这里时离左臂停靠位要大于约 120 mm |
| \`wasteBox.center\` / \`size\` / \`height\` | ${xyz(scene.wasteBox.center)} / ${xyz(scene.wasteBox.size)} / ${scene.wasteBox.height} | ${box.wasteZh}（废弃框，在右臂右边）开口中心和尺寸。右臂够不着中心时，把中心填成开口里右臂够得着的一点 |
| \`sponge.supply\` | ${xyz(scene.sponge.supply)} | 备用海绵的中心，在左臂左边。只有左臂去取 |
| \`wipes.supply\` / \`spacing\` / \`count\` / \`size\` / \`top\` | ${xyz(scene.wipes.supply)} / ${scene.wipes.spacing} / ${scene.wipes.count} / ${xyz(scene.wipes.size)} / ${scene.wipes.top} | 第一张湿巾的中心、相邻两张的间距（沿 X，一张比一张靠前）、一共几张、一团湿巾的大小、顶面高度。按顺序一张一张取 |
| \`sponge.reach\` / \`wipes.reach\` | ${scene.sponge.reach} / ${scene.wipes.reach} | 夹好以后，擦拭头比夹爪尖多伸出多少毫米 |
| \`model.pose\` | ${m.pose} | \`side\` 侧躺，\`prone\` 趴着 |
| \`model.cleftX\` | ${m.cleftX} | ${prone ? "股沟这条线的 X" : "带股沟的那个面的 X（夹爪尖刚碰到表面时的读数）"} |
| \`model.cleftZ\` | ${m.cleftZ} | ${prone ? "股沟处顶面的高度（夹爪尖朝下刚碰到表面时的读数）" : "股沟这条线离桌面的高度"} |
| \`model.cleftStartY\` / \`cleftEndY\` | ${g.startY} / ${g.endY} | 股沟两端的 Y。**每一下都从 Start 擦到 End**，按照你们想要的方向（比如从前往后）决定哪一端是 Start |
| \`model.size\` | ${xyz(m.size)} | 模型的外形：沿 X、沿 Y、高度。只用于示意图、仿真和"急停后要不要退离"的判断 |

## 已知的问题

- **提示词没有在真机上跑过。** 在 Windows 上是用一个"替身执行器"按 RUA 的规则执行的（坐标、可达范围、夹爪夹住时停住、碰到模型时提前停住）。它没有 RUA 的逆运动学和碰撞检查，所以真机上"够不着""姿态被限制"会比仿真里多。
- **${prone ? "夹爪朝下时的可达范围不大" : "夹爪朝正前方够不够得着整条股沟"}，要在真机上先试。** SO-101 只有 5 个自由度，位置够得着不代表这个朝向也摆得出来。先用 \`node scripts/rua_check.mjs --preview\` 问一次 RUA，够不着就把模型挪近。
- **夹爪绕接近方向的转角（\`jaw_yaw_degrees\`）是猜的。** 现在写的是 ${g.orientation.jaw_yaw_degrees}。它决定海绵是横着还是竖着贴在股沟上，要在真机上看一眼再定，改 \`server/harness/geometry.js\` 里的 \`orientation\`。
- **花生酱和模型颜色接近**，"看不出来"的判断会偏乐观或偏保守。建议在股沟里贴一条白色贴片，或者用深色的酱。
- **湿巾又小又软，很难夹。** 让它搭在一个小垫块边缘露出一截，或者包在一小块海绵外面，成功率会高很多。
`;
  const out = path.resolve(ROOT, "..", "2_RUA_Prompt", `cleaning_task_prompt_${version}.md`);
  writeFileSync(out, doc);
  console.log(`written: ${out} (${doc.length} characters)`);
}

build({ version: "side", sceneFile: "config/scene.json" });
build({ version: "prone", sceneFile: "config/scene_prone.json" });
