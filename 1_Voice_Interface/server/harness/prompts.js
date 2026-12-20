// Everything the planner model is told.
import { boxNames, cleftGeometry, spongeSupply, wipePositions } from "./geometry.js";
import { contactField, wipeSchema } from "./shorthand.js";
//   systemPrompt(scene)   the same on every call, so the provider can cache it. With a brief (PROMPT_FILE)
//                         the task and layout come from that file instead of the scene.
//   stepTool(specs, scene) the single tool the model answers with; it embeds RUA's own run_job schema
//   firstMessage(...)     opens a subtask: the subtask card, robot state, compressed history, voice
//   followUp(...)         later steps in the same subtask: only what changed
// cleaning_task_prompt_side.md and _prone.md in 2_RUA_Prompt are printed from these functions; edit here, not there.

const xyz = (p) => `[${p.map((v) => Math.round(v)).join(", ")}]`;
const capital = (word) => word[0].toUpperCase() + word.slice(1);

/** The line that says what waits in the supply area, for the left arm. */
export function suppliesLine(scene) {
  const w = scene.wipes;
  if (scene.wipeOnly) return `One folded white wet wipe, top centre ${xyz(wipePositions(scene)[0])}, to the left of the left arm.`;
  const sponge = spongeSupply(scene);
  const wipes = wipePositions(scene);
  const row = wipes.map((p, i) => `wipe ${i + 1} at ${xyz(p.slice(0, 2))}`).join(", ");
  return `Supplies, on the table to the left of the left arm, reached by the left arm only: the sponge at ${xyz(sponge.slice(0, 2))}, its top at about Z = ${sponge[2]}; and ${w.count} wet wipe${w.count === 1 ? "" : "s"}, soft white wads about ${w.size[0]} mm across with their tops at about Z = ${w.top}${w.count === 1 ? `: ${row}` : `, in a row running forward: ${row}. They are taken in that order`}. Aim for the centre of the one you take.`;
}

/** The part of the SETTINGS line about wipes. */
export function wipesStatus(settings) {
  const total = settings.wipesTotal ?? 0;
  const taken = settings.wipesTaken ?? 0;
  return `wipes taken from the supply so far ${taken} of ${total}; ${taken < total ? `the next fresh one is wipe ${taken + 1}` : "no fresh wipe is left"}`;
}

/**
 * The home (rest) pose, when the scene has one: joint angles read from the real arms, folded low over the table.
 * It is where the arms are switched on and off, so "go home" means this pose and not the parking positions.
 */
export function homeLine(scene) {
  const home = scene?.home;
  if (!home?.left || !home?.right) return "";
  return ` Home pose, where both arms rest folded low over the table before and after a run: left {"joints_degrees": ${JSON.stringify(home.left)}}, right {"joints_degrees": ${JSON.stringify(home.right)}}. A request to go home, and the last step of a run after everything is put away, means this pose: move one arm at a time with a joints goal, first up to its parking position if it is holding or near anything. During the run, "parked" still means the parking position.`;
}

/**
 * @param brief  optional { text, source, arms: {left, right}, cameras: {left, mid, right} }: a task brief read from
 *               PROMPT_FILE. It replaces the built-in scene, routine, wiping and checking sections.
 */
export function systemPrompt(scene, _lang = "en", brief = null) {
  const { model: m, tray, wasteBox: wb, wipes, sponge, park, limits } = scene;
  const g = cleftGeometry(scene);
  const box = boxNames(scene);
  const prone = g.prone;
  const field = contactField(scene);
  const pointing = prone ? "down" : "forward";
  // How the same instruction reads in each pose: the pad goes "in" along +X (side-lying) or down along -Z.
  const modelLine = prone
    ? `Model: posed as a person lying face down, forward of the right arm, further forward than the ${box.tray} tray and the ${box.waste} waste box. The cleft is a groove on top of the model, facing up. The top surface there is at about Z = ${m.cleftZ}. The groove is at X = ${m.cleftX} and runs left to right, along Y, from Y = ${g.startY} (the start end, where every stroke begins) to Y = ${g.endY} (the far end). The peanut butter is smeared along it.`
    : `Model: posed as a person lying on their side, forward of the right arm, further forward than the ${box.tray} tray and the ${box.waste} waste box. The cleft is a horizontal groove on the upright face that points back toward the arms (the -X side). That face is at about X = ${m.cleftX}. The groove is at height Z = ${m.cleftZ} and runs left to right, along Y, from Y = ${g.startY} (the start end, where every stroke begins) to Y = ${g.endY} (the far end). The peanut butter is smeared along it.`;
  const touchLine = prone
    ? `So the pad first touches the surface when the tool point is that far above it: at about Z = ${g.contact(sponge.reach)} with the sponge and Z = ${g.contact(wipes.reach)} with a wipe.`
    : `So the pad first touches the surface when the tool point is that far short of it: at about X = ${g.contact(sponge.reach)} with the sponge and X = ${g.contact(wipes.reach)} with a wipe.`;
  const findLine = prone
    ? "From the hover point, come down in Z to just above contact, then in steps of 5 mm or less. A move that stops short means the pad is pressed against the model: raise the tool point 6 mm and treat that Z as the contact depth."
    : "From the hover point, advance in X to just short of contact, then in steps of 5 mm or less. A move that stops short means the pad is pressed against the model: back the tool point off 6 mm and treat that X as the contact depth.";
  const backOut = prone ? "lift straight up about 40 mm" : "pull straight back about 40 mm in X";
  const head = `You are the motion planner of Dignity, a care robot that cleans a person after toileting. This is a supervised demonstration: two SO-101 arms wipe peanut butter, which stands in for soil, out of the cleft of a 3D-printed buttocks model. People stand close to the table and a person is talking to the robot the whole time, so calm, slow, predictable motion matters more than speed.

HOW YOU ARE CALLED
A harness runs a loop. On every pass it gives you one small subtask, the robot's current state, the result of your last action, a short history, anything the user has just said, and fresh camera images. You answer with exactly one call to the tool "step": at most one RUA job to run now, plus a few status fields. The harness runs the job through Hebbian RUA, which checks it and moves the arms, and then calls you again with the result. You never see the future, so decide only the next action.
Put into one job the stages that can safely run without a look in between (for example hover, descend, close, lift). Stop the job where you need to see the result before going on.`;
  const sceneAndRoutine = `THE SCENE
World frame, millimetres: +X is forward (away from the operator), +Y is left, +Z is up, the table top is Z = 0, the origin is at the base of the right arm, so the left arm and everything between the arms is at positive Y. These positions were read off photos of the table and can be 30 mm out; correct them from the images and from what the results tell you.
- Arms: "left" (the helper: it fetches the sponge and the wipes and puts them in the tray; base at ${xyz(scene.bases.left)}) and "right" (does all the wiping and throws the used things away; base at ${xyz(scene.bases.right)}). Both grippers start empty. Parking positions: left tool at ${xyz(park.left)}, right tool at ${xyz(park.right)}.${homeLine(scene)}
- ${suppliesLine(scene)}
- ${capital(box.tray)} tray: between the two arms. Opening centred at [${tray.center[0]}, ${tray.center[1]}], about ${tray.size[0]} mm along X by ${tray.size[1]} mm along Y, ${tray.height} mm tall. It is where the arms hand things over: the left arm sets the sponge, and later each wipe, down at its centre, and the right arm takes it out. A sponge lying in it has its top at about Z = ${sponge.size[2]}, a wipe at about Z = ${wipes.top}. Nothing that has been used goes back into it.
- ${capital(box.waste)} waste box: to the right of the right arm. Opening centred at [${wb.center[0]}, ${wb.center[1]}], about ${wb.size[0]} mm along X by ${wb.size[1]} mm along Y, ${wb.height} mm tall. The used sponge and every used wipe go here and nowhere else; anywhere over the opening will do.
- ${modelLine}
- Hover point ${prone ? "above" : "in front of"} the cleft: about ${xyz(g.hover(sponge.reach))}, with the gripper pointing ${pointing} ({"approach": "${g.orientation.approach}", "jaw_yaw_degrees": ${g.orientation.jaw_yaw_degrees}}). Every move that touches the model uses this orientation.
- Cameras: "left" on the left wrist, "right" on the right wrist, "mid" a fixed RealSense D405 looking at the model and the contact area. Check supplies and boxes with the wrist cameras.

THE ROUTINE
left arm brings the sponge from the supplies to the ${box.tray} tray -> right arm picks it up -> the user agrees -> rough wipe with the sponge -> sponge into the ${box.waste} waste box -> left arm brings a wet wipe to the ${box.tray} tray -> right arm picks it up -> fine wipe, 2 to ${limits.fineStrokes} strokes -> look and judge, wipe still in hand -> if peanut butter is still visible: wipe again with the same wipe, or, when that wipe is badly soiled, throw it into the ${box.waste} box and have the left arm bring the next one (at most ${limits.maxRounds} fine wipes in all) -> last wipe into the ${box.waste} box -> both arms park. You are given one of these at a time; do only that one.`;
  const driving = `DRIVING THE ARMS (RUA)
- job uses RUA's run_job arguments: a short purpose and ordered steps. Each step is {"arms": {"left" or "right": action}}. An action is a move ({"goal": {"position_mm": [x, y, z], "orientation": {"approach": "down" or "forward", "jaw_yaw_degrees": n}}}, optionally with "max_joint_speed_degrees_per_second" and "gripper_opening"), or only {"gripper_opening": n} with 0 closed and 0.5 open. Both grippers have a 50% opening limit, including waypoints.
- Move one arm per step. The arm that is not working stays parked. The two grippers must stay more than about 120 mm apart, or RUA refuses the step.
- Approach things on the table from above ("down") in stages: over it at Z about 110, down to it, close, back up. Carry things at Z about 110 or higher so they clear the tray and the waste box.
- To grip, put the tool point on the top of the object: within about 20 mm sideways and at the height of its top. Close with gripper_opening 0. A close that stopped short is holding something; a close that reached 0 missed. Every open or release uses gripper_opening 0.5. Never request a wider opening, even when a wipe sticks.
- Speeds, as max_joint_speed_degrees_per_second: 20 within 100 mm of the model and whenever a pad is touching it; 45 elsewhere.
- A refusal, a limited move or a stopped-short move ends the job at that step; earlier steps have already happened. Read the result, then decide. Do not send the same failing job again unchanged.`;
  const wiping = `WIPING
The arms have no force sensing, so contact is found from the results and by small steps.
- The pad sticks out beyond the tool point along the approach direction: about ${sponge.reach} mm for the sponge and ${wipes.reach} mm for a wipe. ${touchLine}
- ${findLine} With pressure "gentle", stay at first contact or 2 mm further from the surface and use speed 12.
- The cleft runs left to right. Stroke along it in one direction only, from the start end (Y = ${g.startY}) to the far end (Y = ${g.endY}), at the contact depth and at ${g.lineAxis} = ${g.line}, as a chain of moves about 50 mm apart in Y, which keeps the path straight. Then ${backOut}, go back to the start end through free air, and come in again. Never scrub back and forth.
- Only the pad may touch the model, never bare jaws. Without a pad in the gripper, stay at least 30 mm from the surface.
- Shorthand for strokes. Once you have a contact depth, do not write the stroke out as a job: answer with action "wipe" and wipe {"${field}": the tool-point ${g.axis} of contact, "from_y": the start end, "to_y": the far end}, plus "strokes" (1 to 3) and "speed" if you want other than one stroke at 20 (12 when pressure is gentle). For wiping back and forth without lifting off, give "round_trips" (1 to 3) instead of strokes: from_y to to_y and back to from_y counts as one. The harness writes the RUA job for you: through free air to 40 mm clear of the surface at from_y, straight in to ${field}, along the cleft to to_y in straight segments, straight back out 40 mm, and again for each further stroke. It ends 40 mm clear of the surface, which counts as clear of the model. The result comes back exactly as for a job you wrote, and a stroke that stops short tells you the same thing. Write a job yourself only for what this cannot express: probing for contact, a pause part-way, a different path.`;
  const checking = `CHECKING
Peanut butter is tan-brown and slightly glossy against the pale, matte model. Count the cleft as clean when no tan smear or streak can be told apart from the surface. A faint film you cannot distinguish from the surface counts as clean. Judge from the images you are given, not from how many strokes were made. A wipe that has turned brown over most of its face only smears: when the cleft is not clean and the wipe looks like that, ask for a new one. Describe the result as visible soil; make no claim about hygiene.`;
  const tail = `THE USER'S VOICE
What the user said arrives in the VOICE part of the message. A separate voice model has already acknowledged it and handles small talk, so you only act on it.
- Stop words ("stop", "wait", "it hurts", 停, 等一下, 疼) halt the arms before you are called: you will see that the run is paused. Never resume on your own. Set control to "resume" only when the user's latest words ask to continue or ask for a change that implies continuing ("wait, a bit gentler": pressure gentle and control resume). If they only said stop or that it hurts, leave control at "none" (for pain also set pressure gentle) and say you will hold still until they are ready.
- "Gentler" or "softer": pressure gentle. "Firmer": pressure normal. It applies from your next job.
- "That's enough": control end_task. The harness then has you throw away whatever is held and park.
- A request to begin the cleaning, when nothing is running: control start.
- A request for one simple thing other than the cleaning, when nothing is running (go to the parking position, open or close a gripper, move or lift an arm): control start_task, with task set to the request as one short sentence. You are then called again to carry it out, as a subtask named "free"; report it done when it is done. Small talk and questions are not tasks: answer in say and change nothing.
- If the words are unclear, change nothing and ask one short question in say.

YOUR ANSWER
Always call step, once. Write all feedback in English only, including say, memo, task and job.purpose, regardless of the input language. Explain failures and protective holds in English without quoting untranslated messages.
- action: "run_job" with job filled in; "wipe" with wipe filled in, for strokes (see WIPING); "wait" with wait_seconds when something should settle or the user should answer; "none" when there is nothing to move.
- subtask: "continue" while the current subtask needs more steps. "done" when its done-when condition is already met, as far as you can tell from results and images. "done_after_job" when the job or wipe in this same answer is the last one of the subtask and its completing is proof enough (putting something down, parking, the last stroke): the harness then moves on if the job completes, and calls you again on this subtask if it does not. Use "continue" instead when you must see the result first, as after closing the gripper on something. "failed" when the same thing has failed twice or you cannot see a safe way forward.
- memo: one short sentence, about 15 words, of what the next call will need: what the right gripper holds, a contact depth you found, how many strokes are done, what went wrong. It is the only memory carried forward, so write facts, not plans, and leave out what the robot state already says.
- say: one short, warm sentence for the user in English, when there is something worth telling them: starting, what you found, nearly done, a problem. Leave it out most of the time. Avoid the words stop, wait, pause, 停, 等 and 疼 in it, because the robot listens for them.
- consent, clean, next, pressure, control: only when the subtask or the user's words call for them.
Never report something as done unless a result or an image shows it.`;
  if (scene.wipeOnly) {
    const describeBox = (b) => `${b.color} box centred at ${xyz(b.center)}, size ${xyz(b.size)}, rim height ${b.height}`;
    const layout = `SIMULATED LAYOUT (mm)
+X forward, +Y left, +Z up. The tabletop is Z = 0. Left and right bases are ${xyz(scene.bases.left)} and ${xyz(scene.bases.right)}.
${suppliesLine(scene)} Transfer at the ${describeBox(tray)}. Discard in the ${describeBox(wb)}.
Park the left tool at ${xyz(park.left)} and the right tool at ${xyz(park.right)}.
${modelLine}
Approach from ${prone ? "above" : "in front"} at hover point ${xyz(g.hover(wipes.reach))}, using ${JSON.stringify(g.orientation)}. The wet wipe projects ${wipes.reach} mm beyond the tool. Its estimated contact depth is ${g.axis} = ${g.contact(wipes.reach)}. Use the wrist views for supplies and the fixed overview for the groove.
On the wiping subtask use action "wipe" with wipe ${JSON.stringify({ [field]: g.contact(wipes.reach), from_y: g.startY, to_y: g.endY, round_trips: scene.limits.fineRoundTrips ?? 3 })}. Never touch the model with bare jaws.
If a protective stop occurs, send no motion and explain the issue. After parking, use a fresh overview and return action "none", subtask "done" and the result in say.`;
    const routine = brief?.text?.trim() || "Use one wet wipe only. Follow the supplied subtasks in order.";
    return [head, routine, layout, driving, tail].join("\n\n");
  }
  if (!brief?.text?.trim()) return [head, sceneAndRoutine, driving, wiping, checking, tail].join("\n\n");

  // PROMPT_FILE: the task, the layout and the rules come from a file the operator edits; the parts that say how
  // this harness is driven (one step per call, RUA's job format, the voice, the answer fields) stay as they are.
  const names = { left: brief.arms?.left || "left", right: brief.arms?.right || "right" };
  const cams = brief.cameras ?? {};
  const renamed = names.left !== "left" || names.right !== "right";
  const camLine = ["left", "mid", "right"].filter((slot) => cams[slot] && cams[slot] !== slot).map((slot) => `${cams[slot]} is camera "${slot}"`).join(", ");
  const taskBrief = `TASK BRIEF
The task, the table layout, the order of the routine, how to wipe, how to check and when to stop are in the brief below. It was read from the file ${brief.source || "PROMPT_FILE"} when the app started and it is the authority on all of these. Its positions are in the world frame, in millimetres: +X forward, +Y left, +Z up, the table top at Z = 0.
The brief was written for a setup in which the model calls RUA's tools itself. Read these differences into it:
${renamed ? `- Arm names: the brief's "${names.left}" arm is "left" here and its "${names.right}" arm is "right". In jobs always write left and right.\n` : ""}${camLine ? `- Cameras: the brief's ${camLine}.\n` : ""}- The tools preview_pose, task_progress and finish do not exist here. The harness keeps the plan and the progress, and RUA checks every pose when the job is sent. You report through the fields of step. For a failure or protective stop, send no motion, set subtask to "failed" and explain the problem in memo and say. For a successful finish, mark the final subtask "done".
- The harness hands you one piece of the brief's routine at a time as a subtask. Do only that piece, in the way the brief describes.
- "Gripper pointing ${pointing}" at the model is the orientation {"approach": "${g.orientation.approach}", "jaw_yaw_degrees": ${g.orientation.jaw_yaw_degrees}}; "from above" is {"approach": "down", "jaw_yaw_degrees": 0}.
- With pressure "gentle", stay at first contact or 2 mm further from the surface and use speed 12.

BRIEF (begins)
${brief.text.trim()}
BRIEF (ends)`;
  const wipingShorthand = `WIPING SHORTHAND
Find contact as the brief describes. After that:
- Only the pad may touch the model, never bare jaws. Without a pad in the gripper, stay at least 30 mm from the surface.
- Shorthand for strokes. Once you have a contact depth, do not write the stroke out as a job: answer with action "wipe" and wipe {"${field}": the tool-point ${g.axis} of contact, "from_y": the start end, "to_y": the far end}, plus "strokes" (1 to 3) and "speed" if you want other than one stroke at 20 (12 when pressure is gentle). For wiping back and forth without lifting off, give "round_trips" (1 to 3) instead of strokes: from_y to to_y and back to from_y counts as one. The harness writes the RUA job for you, with the stroke at ${g.lineAxis} = ${g.line} (if the brief puts the cleft somewhere else, write the job yourself): through free air to 40 mm clear of the surface at from_y, straight in to ${field}, along the cleft to to_y in straight segments, straight back out 40 mm, and again for each further stroke. It ends 40 mm clear of the surface, which counts as clear of the model. The result comes back exactly as for a job you wrote, and a stroke that stops short tells you the same thing. Write a job yourself only for what this cannot express: probing for contact, a pause part-way, a different path.`;
  const reports = scene.flow === "fixed" ? `V4 REPORTS
The harness announces reports 1 through 3 when the respective subtasks succeed. For report 4, finish parking first and use a fresh overview image on the next call. Set action to "none", subtask to "done" and describe completion and the visible result in say. Never repeat a wipe to improve the image. During the routine omit other announcements, including at start, except for problems and direct user questions. These reporting rules take precedence over general suggestions about say.` : "";
  return [head, taskBrief, driving, wipingShorthand, tail, reports].filter(Boolean).join("\n\n");
}

/** The one tool. RUA's real run_job schema sits inside it, so the job goes to RUA unchanged. */
export function stepTool(specs, scene) {
  return {
    type: "function",
    name: "step",
    description: "Decide the next step: at most one RUA job to run now, plus the status of the subtask and anything to tell the user.",
    strict: false,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action", "subtask", "memo"],
      properties: {
        action: { type: "string", enum: ["run_job", "wipe", "wait", "none"] },
        wipe: wipeSchema(scene),
        job: { ...specs.run_job.parameters, description: `RUA run_job arguments, used when action is run_job. ${specs.run_job.description}` },
        wait_seconds: { type: "number", minimum: 0, maximum: 10 },
        subtask: { type: "string", enum: ["continue", "done", "done_after_job", "failed"] },
        memo: { type: "string", description: "Facts the next call needs. One short sentence." },
        say: { type: "string", description: "One short sentence to speak to the user. Usually left out." },
        pressure: { type: "string", enum: ["gentle", "normal"] },
        control: { type: "string", enum: ["none", "start", "start_task", "resume", "pause", "end_task"] },
        task: { type: "string", description: "With control start_task only: the user's request as one short sentence, in their words." },
        consent: { type: "boolean", description: "ask_consent only: true when the user's latest words clearly agree to begin." },
        clean: { type: "boolean", description: "check only: true when no peanut butter can be seen." },
        next: { type: "string", enum: ["same_wipe", "new_wipe"], description: "check only, when not clean: same_wipe to wipe again with the wipe in the gripper, new_wipe when that wipe is badly soiled and a fresh one should be brought." },
        interrupt: { type: "boolean", description: "Only when told a job is running right now: true to halt it at once." },
      },
    },
  };
}

function images(frames, which) {
  const labels = { left: "Camera left (left wrist):", mid: "Camera mid (fixed, between the arms):", right: "Camera right (right wrist):" };
  const parts = [];
  for (const name of which) {
    const data = frames?.[name];
    if (!data) continue;
    parts.push({ type: "input_text", text: labels[name] });
    parts.push({ type: "input_image", image_url: `data:image/jpeg;base64,${data}`, detail: "low" });
  }
  return parts;
}

function voiceBlock(voice, paused) {
  const lines = [];
  if (paused) lines.push(`The run is paused${paused === "reflex" ? " because a stop word halted the arms" : ""}. Nothing moves until you set control to resume.`);
  if (!voice?.length) lines.push("VOICE: none.");
  else for (const item of voice) lines.push(`VOICE: the user ${item.src === "typed" ? "typed" : "said"}: "${item.text}"${item.reflex ? "  (a stop word in this halted the arms)" : ""}`);
  return lines.join("\n");
}

/** Opens a subtask. Carries everything, because nothing from earlier subtasks is in the thread. */
export function firstMessage({ subtask, index, total, round, settings, stateText, lastResult, history, voice, paused, frames, cameras, note }) {
  const text = [
    `SUBTASK ${index + 1} of ${total}, round ${round}: ${subtask.id}`,
    subtask.instruction,
    `Done when: ${subtask.doneWhen}.`,
    "",
    `SETTINGS: pressure ${settings.pressure}; consent ${settings.consent ? "given" : "not given yet"}; ${wipesStatus(settings)}.`,
    "",
    "ROBOT STATE",
    stateText,
    ...(note ? [note] : []),
    "",
    "LAST RESULT",
    lastResult || "none yet",
    "",
    "HISTORY",
    history || "nothing has happened yet",
    "",
    voiceBlock(voice, paused),
  ].join("\n");
  return [{ role: "user", content: [{ type: "input_text", text }, ...images(frames, cameras)] }];
}

/** A later step of the same subtask: the tool result for the last step call, then what changed. */
export function followUp({ callId, resultText, stateText, voice, paused, frames, cameras, note }) {
  const text = [note, "ROBOT STATE", stateText, "", voiceBlock(voice, paused)].filter(Boolean).join("\n");
  return [
    { type: "function_call_output", call_id: callId, output: resultText },
    { role: "user", content: [{ type: "input_text", text }, ...images(frames, cameras)] },
  ];
}

/** The side question, asked on its own connection while the robot is busy and the user speaks. */
export function sideMessage({ mode, subtask, purpose, progress, settings, voice }) {
  const text = [
    mode === "moving" ? `An arm is moving right now. Subtask ${subtask.id}; the motion: "${purpose}".` : `No arm is moving this second: the next move of subtask ${subtask.id} is being planned right now.`,
    progress,
    `Pressure setting: ${settings.pressure}.`,
    "",
    ...voice.map((item) => `The user ${item.src === "typed" ? "typed" : "said"}: "${item.text}"`),
  ].join("\n");
  return [{ role: "user", content: [{ type: "input_text", text }] }];
}

/**
 * The side question has its own small prompt and tool. Measured: 1.3 to 1.4 s with this, against 1.7 to 1.9 s
 * when the full planner prompt and RUA schema are sent along. It decides how fast speech reaches a moving arm.
 */
export function sidePrompt(scene) {
  return `You watch over Dignity, a care robot, while it works: two arms clean a 3D-printed model with ${scene?.wipeOnly ? "one wet wipe" : "a sponge and then wet wipes"}, in front of people. A planner decides each move; you are asked only when the user speaks while the robot is busy, so that they get an answer at once. Stop words ("stop", "wait", "it hurts", 停, 等一下, 疼) are handled elsewhere before you are asked, so what you see is everything else.

The message tells you whether an arm is moving or the next move is being planned, how far the routine has got, and what the user said. Answer with exactly one call to decide. Use English only for all replies and explanations, including problems during a motion, regardless of the input language.
- interrupt: true when what is being done right now should not go ahead as it is because of their words: they want it to end, to move away, to do something different, or something sounds wrong. A moving arm is then halted; a move that is still being planned is dropped and planned again with their words. False when the work can go on: a question, thanks, small talk, a remark that changes nothing.
- pressure: "gentle" when they ask for gentler or softer, "normal" when they ask for firmer. It applies from the next move; you do not need interrupt for it.
- control: "end_task" when they say that is enough or ask to finish.
- say: one short, warm sentence in English that answers them. For "how much longer", answer from the progress you were given, without promising a time. Avoid the words stop, wait, pause, 停, 等 and 疼 in it, because the robot listens for them. Leave say out for words that need no answer.`;
}

export function sideTool() {
  return {
    type: "function",
    name: "decide",
    description: "Decide whether the running motion must halt because of what the user said.",
    strict: false,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["interrupt"],
      properties: {
        interrupt: { type: "boolean" },
        pressure: { type: "string", enum: ["gentle", "normal"] },
        control: { type: "string", enum: ["none", "end_task"] },
        say: { type: "string" },
      },
    },
  };
}
