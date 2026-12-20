// The cleaning routine as a list of small subtasks. The harness walks this list; each planner call works on
// exactly one of them. Edit the wording here to change what the robot is asked to do.
//
// The orange tray is where the two arms hand things over: the left arm fetches the sponge, and later each
// wet wipe, from the supplies on its left and puts it in the tray; the right arm takes it out, wipes, and
// drops it in the blue waste box. After a fine wipe the result is checked with the wipe still in the gripper:
// clean, and the wipe is thrown away and the arms park; not clean, and either the same wipe goes again or,
// when it is badly soiled, it is thrown away and the left arm brings the next one.
import { boxNames } from "./geometry.js";

/**
 * kind: "motion"  the planner drives the arms with RUA jobs until the subtask is done
 *       "voice"   no motion; wait for the user to speak, then let the planner read the answer
 *       "check"   look at the result and decide what comes next
 * title / titleEn: the name the page shows, in Chinese and in English.
 */
export function buildWorkflow(scene) {
  if (scene.flow === "fixed") return fixedWorkflow(scene);
  if (scene.flow === "prompt") return promptWorkflow(scene);
  const { limits } = scene;
  const box = boxNames(scene);
  // Side-lying: the cleft is on the face toward the arms. Face down: it is on top.
  const where = scene.model.pose === "prone" ? "above" : "in front of";
  const pointing = scene.model.pose === "prone" ? "down" : "forward";
  const putInTray = `carry it over the ${box.tray} tray, lower it into the tray, open the gripper, lift clear, and return the left arm to its parking position`;
  return [
    {
      id: "left_supply_sponge",
      title: `左臂取海绵，放进${box.trayZh}`,
      titleEn: `Left arm: sponge → ${box.tray} tray`,
      kind: "motion",
      arm: "left",
      instruction: `Pick the sponge up from the supply area to the left of the left arm with the left gripper, from above. Then ${putInTray}.`,
      doneWhen: `the sponge is in the ${box.tray} tray, the left gripper is open and empty, and the left arm is parked`,
    },
    {
      id: "right_pick_sponge",
      title: `右臂从${box.trayZh}夹起海绵`,
      titleEn: "Right arm: pick up the sponge",
      kind: "motion",
      arm: "right",
      instruction: `Pick the sponge up from the ${box.tray} tray with the right gripper, from above, and lift it clear of the tray. Then go to the hover point ${where} the cleft with the gripper pointing ${pointing}, so the sponge leads.`,
      doneWhen: `a close of the right gripper stopped short on the sponge, and the right arm is hovering ${where} the cleft with the sponge`,
    },
    {
      id: "ask_consent",
      title: "征得同意后才接触",
      titleEn: "Ask consent before touching",
      kind: "voice",
      arm: null,
      instruction: "The sponge is ready and nothing has touched the model yet. The harness has asked the user whether you may begin. Read their answer.",
      doneWhen: "the user's latest words clearly agree to begin (set consent true); otherwise keep waiting",
    },
    {
      id: "rough_wipe",
      title: "海绵粗擦",
      titleEn: "Rough wipe (sponge)",
      kind: "motion",
      arm: "right",
      instruction: `Rough clean. Wipe the cleft with the sponge: find contact, then stroke along the cleft from its start end to its far end, up to ${limits.roughStrokes} strokes. End with the pad off the model; a wipe shorthand already ends 40 mm clear of the surface, so no further move is needed after it.`,
      doneWhen: `${limits.roughStrokes} strokes are done (or the surface already looks wiped) and the pad is off the model`,
    },
    {
      id: "right_discard_sponge",
      title: `右臂把海绵丢进${box.wasteZh}`,
      titleEn: `Right arm: sponge → ${box.waste} waste box`,
      kind: "motion",
      arm: "right",
      instruction: `The rough clean is over and the sponge is used up. Carry it over the ${box.waste} waste box, open the gripper above it, and lift clear. Anywhere over the opening will do; if its centre is a long reach, use the part nearest the right arm. Do not put it back in the ${box.tray} tray.`,
      doneWhen: `the sponge is in the ${box.waste} box and the right gripper is open and empty`,
    },
    {
      id: "left_supply_wipe",
      title: `左臂取一张湿巾，放进${box.trayZh}`,
      titleEn: `Left arm: fresh wipe → ${box.tray} tray`,
      kind: "motion",
      arm: "left",
      instruction: `Pick up the next fresh wet wipe from the supply area to the left of the left arm with the left gripper, from above. SETTINGS says which wipe is next; the ones before it are already gone. Then ${putInTray}.`,
      doneWhen: `a fresh wipe is in the ${box.tray} tray, the left gripper is open and empty, and the left arm is parked`,
    },
    {
      id: "right_pick_wipe",
      title: `右臂从${box.trayZh}夹起湿巾`,
      titleEn: "Right arm: pick up the wipe",
      kind: "motion",
      arm: "right",
      instruction: `Pick the wet wipe up from the ${box.tray} tray with the right gripper, from above. Then go to the hover point ${where} the cleft with the gripper pointing ${pointing}. Keep hold of this wipe until you are told to throw it away.`,
      doneWhen: `a close of the right gripper stopped short on the wipe, and the right arm is hovering ${where} the cleft with it`,
    },
    {
      id: "fine_wipe",
      title: "湿巾精擦",
      titleEn: "Fine wipe (wet wipe)",
      kind: "motion",
      arm: "right",
      instruction: `Fine clean, with the wipe the right gripper is holding. Wipe the cleft to take off what is still on it: find contact (or reuse the contact depth from an earlier round), then stroke along the cleft from its start end to its far end, 2 to ${limits.fineStrokes} strokes. Keep hold of the wipe. End with the pad off the model; a wipe shorthand already ends 40 mm clear of the surface, so no further move is needed after it.`,
      doneWhen: `2 to ${limits.fineStrokes} strokes are done (or it already looks clean) and the pad is off the model`,
    },
    {
      id: "check",
      title: "视觉检查是否擦干净",
      titleEn: "Visual check: is it clean?",
      kind: "check",
      arm: "right",
      instruction:
        "Look at the cleft in the images and decide whether any peanut butter can still be seen. The right gripper is still holding the wipe: keep hold of it. If the right arm blocks the view, first move it to its parking position, wipe in hand, then judge on the next step. Set clean true or false. If it is not clean, also set next: same_wipe to wipe again with the wipe in the gripper when it still has clean surface left, or new_wipe when the wipe is badly soiled (brown over most of its face), so that it is thrown away and a fresh one is brought. SETTINGS says whether a fresh wipe is left.",
      doneWhen: "you have judged the latest images and set clean (and next, if not clean)",
    },
    {
      id: "right_discard_wipe",
      title: `右臂把湿巾丢进${box.wasteZh}`,
      titleEn: `Right arm: wipe → ${box.waste} waste box`,
      kind: "motion",
      arm: "right",
      instruction: `Carry the used wipe over the ${box.waste} waste box, open the gripper above it, and lift clear. Anywhere over the opening will do; if its centre is a long reach, use the part nearest the right arm.`,
      doneWhen: `the wipe is in the ${box.waste} box and the right gripper is open and empty`,
    },
    {
      id: "park",
      title: "双臂回位",
      titleEn: "Both arms park",
      kind: "motion",
      arm: "right",
      instruction: `Return both arms to their parking positions, one arm at a time, with the grippers open and empty. If the left gripper is still holding something, first set it down in the ${box.tray} tray.`,
      doneWhen: "both arms are parked",
    },
  ];
}

/**
 * scene.flow "prompt": no list of steps to walk. The task brief (PROMPT_FILE) says what to do, and the planner
 * works through it from start to finish as one subtask, keeping track of where it is in its memo. A short
 * second subtask puts the arm away, which is also where "that's enough" jumps to.
 */
function promptWorkflow(scene) {
  const box = boxNames(scene);
  return [
    {
      id: "routine",
      title: "按任务说明从头做到尾",
      titleEn: "The whole task, as the prompt describes it",
      kind: "motion",
      arm: "right",
      maxSteps: 90,
      instruction:
        "Carry out the task in the brief from its first step to its last, in the order given there. Nobody hands you one step at a time: work out from the result of your last job, your memo and the images which step you are on, and do the next thing. Begin every memo with the step you are on, for example \"step 2, sponge held, contact X 243\". Do not stop to ask before touching the model.",
      doneWhen: `every step of the brief is done: the used sponge and the used wipe are in the ${box.waste} waste box and the right gripper is open and empty`,
    },
    {
      id: "park",
      title: "右臂回位",
      titleEn: "Right arm back home",
      kind: "motion",
      arm: "right",
      instruction: `Put the right arm away. If its gripper still holds anything, carry it over the ${box.waste} waste box and open the gripper there first. Then return the right arm to its home pose. The left arm is not used: leave it where it is.`,
      doneWhen: "the right gripper is empty and the right arm is in its home pose",
    },
  ];
}

/**
 * scene.flow "fixed": the same hand-over, done once and always the same way. No question before touching, no
 * check and no second round: one stroke with the sponge, then the wet wipe back and forth, then park.
 * The ids are the ones of the checked routine, so the harness and the page treat both alike.
 */
function fixedWorkflow(scene) {
  const trips = scene.limits.fineRoundTrips ?? 3;
  // Keep pick / contact / release separately observable while showing the six
  // operator-facing steps from the Markdown.
  const stages = [
    [["left_supply_sponge"], "Left · Sponge to tray"],
    [["right_pick_sponge", "rough_wipe"], "Right · One sponge stroke"],
    [["right_discard_sponge"], "Right · Discard sponge and park"],
    [["left_supply_wipe"], "Left · Wet wipe to tray"],
    [["right_pick_wipe", "fine_wipe"], `Right · ${trips} wet wipe round trips`],
    [["right_discard_wipe", "park"], "Right · Discard wipe and park"],
  ].slice(scene.wipeOnly ? 3 : 0);
  const edits = {
    right_discard_sponge: {
      instruction: (text) => `${text} Verify the gripper is empty from the wrist image and return the right arm to its parking position before the next handover.`,
      doneWhen: (text) => `${text} and the right arm is parked`,
    },
    park: {
      instruction: (text) => `${text} After parking, examine a fresh overview image. Report the visible condition of the cleft in say, or say that it cannot be seen. Do not repeat a wipe or claim hygiene. Use done with no motion for this final observation.`,
    },
    rough_wipe: {
      instruction: "Rough clean. Find contact at the start end of the cleft, then make exactly one stroke with the sponge, from the start end to the far end. No second stroke. End with the pad off the model; a wipe shorthand already ends 40 mm clear of the surface, so no further move is needed after it.",
      doneWhen: "the one stroke has run the whole length of the cleft and the pad is off the model",
    },
    left_supply_wipe: {
      instruction: (text) => text.replace("the next fresh wet wipe", "the wet wipe").replace(" SETTINGS says which wipe is next; the ones before it are already gone.", ""),
      doneWhen: (text) => text.replace("a fresh wipe", "the wipe"),
    },
    fine_wipe: {
      instruction: `Fine clean, with the wipe the right gripper is holding. Find contact at the start end (the contact depth found with the sponge, moved by the difference in reach, is the place to expect it), then wipe back and forth ${trips} times: start end to far end and back to the start end counts as one, with the pad staying on the surface. Send it as one wipe shorthand with round_trips ${trips}. No more passes than that. It ends 40 mm clear of the surface, so no further move is needed after it.`,
      doneWhen: `all ${trips} back-and-forth passes are done and the pad is off the model`,
    },
    right_discard_wipe: {
      instruction: (text) => `${text} Confirm from the wrist camera that the gripper is empty; if the wipe clings to a jaw, keep the opening at 50% and give one small sideways shake over the box.`,
    },
  };
  if (scene.wipeOnly) {
    edits.fine_wipe.instruction = `Use the wet wipe held by the right arm. Approach the start of the groove at the wet wipe contact depth. Send one wipe action with round_trips set to ${trips}, staying in contact until the last return. Withdraw 40 mm. Do not repeat.`;
  }
  return buildWorkflow({ ...scene, flow: undefined })
    .filter((task) => stages.some(([ids]) => ids.includes(task.id)))
    .map((task) => {
      const stage = stages.findIndex(([ids]) => ids.includes(task.id));
      const edit = edits[task.id] ?? {};
      const apply = (field) => (typeof edit[field] === "function" ? edit[field](task[field]) : edit[field] ?? task[field]);
      return { ...task, stage: stage + 1, stageTitle: stages[stage][1],
        instruction: `V4 step ${stage + 1} of ${stages.length}. ${apply("instruction")}`, doneWhen: apply("doneWhen") };
    });
}

/** After a check that still shows peanut butter: where the routine goes on. */
export const AFTER_CHECK = {
  same_wipe: "fine_wipe", // straight back, the wipe still in the gripper
  new_wipe: "left_supply_wipe", // after the soiled wipe has gone into the waste box
};
