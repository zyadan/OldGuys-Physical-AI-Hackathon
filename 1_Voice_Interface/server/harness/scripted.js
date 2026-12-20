// A planner with no model behind it. It answers the same "step" calls from fixed rules and the scene's
// coordinates, and emits the same RUA jobs a model would. Two uses: the harness can be tested without an API
// key (BRAIN=fake), and it is a deterministic baseline to compare the model against.
import { OPEN } from "./gripper.js";
import { boxNames, cleftGeometry, spongeSupply, wipePositions } from "./geometry.js";
import { contactField } from "./shorthand.js";
const RE = {
  start: /\b(clean|wipe|help me|start|begin)\w*|擦|清洁|帮我|开始/i,
  yes: /\b(yes|yeah|sure|okay|ok|go ahead|please do|you may)\b|好的?|可以|行|嗯|开始吧/i,
  no: /\b(no|not yet|don'?t|wait|stop)\b|不|别|等/i,
  resume: /\b(continue|go on|go ahead|carry on|resume|keep going|ready)\b|继续|接着/i,
  gentler: /\b(gentl|soft|light|easy)|轻|温柔/i,
  enough: /\b(enough|that'?s it|finish|end it)\b|可以了|够了|结束|就这样/i,
  simple: /\b(home|park|origin|open|close)\b|原点|回位|归位|复位|张开|松开|闭合|合上|夹紧|夹爪/i,
  clean: /\b(clean|wipe)\w*|擦|清洁/i,
  pain: /\b(ouch|hurts?|hurting|pain\w*|too hard|too rough)\b|疼|痛|太重/i,
};

export class ScriptedPlanner {
  constructor({ scene, thinkMs = 5 }) {
    this.name = "scripted (rules)";
    this.scene = scene;
    this.thinkMs = thinkMs;
    this.retries = 0;
    this.thinking = false;
    this.key = "";
    this.stage = 0;
    this.calls = 0;
    this.dropped = 0;
    this.current = null;
  }

  warm() {}
  close() {}

  /** Same contract as the real session: the request in flight is dropped, its think() rejects as abandoned. */
  abandon() {
    const current = this.current;
    if (!current) return false;
    this.current = null;
    this.thinking = false;
    this.dropped += 1;
    clearTimeout(current.timer);
    current.reject(Object.assign(new Error("abandoned"), { abandoned: true }));
    return true;
  }

  think({ meta }) {
    this.thinking = true;
    this.calls += 1;
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const current = { reject };
      current.timer = setTimeout(() => {
        this.current = null;
        const voice = (meta.voice ?? []).map((v) => v.text).join(" ");
        const args = this.#decide(meta, voice); // decided only when the answer is delivered, as with a real model
        this.thinking = false;
        resolve({ id: `scripted_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, callId: "call_scripted", args, text: "", ms: Math.round(performance.now() - startedAt), usage: null });
      }, this.thinkMs);
      this.current = current;
    });
  }

  #decide(meta, voice) {
    const out = { action: "none", subtask: "continue", memo: "" };

    if (meta.mid) {
      if (RE.gentler.test(voice)) return { ...out, interrupt: false, pressure: "gentle", say: "Going gentler from the next stroke.", memo: "user asked for gentler" };
      if (RE.enough.test(voice)) return { ...out, interrupt: true, control: "end_task", say: "All right, finishing up.", memo: "user asked to end" };
      return { ...out, interrupt: false, memo: "nothing to change" };
    }
    if (meta.phase === "idle" || meta.phase === "done") {
      // One simple request ("go home", "open the left gripper") instead of the routine.
      if (RE.simple.test(voice) && !RE.clean.test(voice)) return { ...out, control: "start_task", task: voice.trim(), say: "Okay.", memo: "single request" };
      if (RE.start.test(voice)) return { ...out, control: "start", say: this.scene.wipeOnly ? "I'll get the wet wipe ready." : "Of course. Let me get the sponge ready.", memo: "user asked to start" };
      return { ...out, memo: "no request" };
    }
    if (meta.phase === "paused") {
      if (RE.enough.test(voice)) return { ...out, control: "end_task", say: "All right, finishing up.", memo: "ending on request" };
      if (RE.pain.test(voice)) return { ...out, pressure: "gentle", say: this.scene.wipeOnly ? "I'll wait for you to say continue. Then I'll use a lighter touch." : "I'm sorry. I'll hold still until you are ready.", memo: "pain reported; staying paused" };
      if (RE.gentler.test(voice) || RE.resume.test(voice) || (RE.yes.test(voice) && !RE.no.test(voice))) {
        return { ...out, control: "resume", ...(RE.gentler.test(voice) ? { pressure: "gentle" } : {}), say: "Continuing, gently.", memo: "resumed on request" };
      }
      return { ...out, say: "I'm holding still. Tell me when you're ready.", memo: "still paused" };
    }
    if (RE.enough.test(voice)) return { ...out, control: "end_task", say: "All right, finishing up.", memo: "ending on request" };
    const extra = RE.gentler.test(voice) ? { pressure: "gentle", say: "Going gentler." } : {};
    const pressure = extra.pressure ?? meta.settings.pressure;

    const key = `${meta.subtask.id}#${meta.round}#${meta.attempt}`;
    if (key !== this.key) {
      this.key = key;
      this.stage = 0;
      this.retries = 0;
    }
    const stage = this.stage;
    this.stage += 1;

    const s = this.scene;
    const down = { approach: "down", jaw_yaw_degrees: 180 };
    const forward = { approach: "forward", jaw_yaw_degrees: 0 };
    const move = (arm, position, orientation, speed = 45, more = {}) => ({ arms: { [arm]: { goal: { position_mm: position.map(Math.round), orientation }, max_joint_speed_degrees_per_second: speed, ...more } } });
    const grip = (arm, opening) => ({ arms: { [arm]: { gripper_opening: opening } } });
    const job = (purpose, steps, memo) => ({ ...out, ...extra, action: "run_job", job: { purpose, steps }, memo });
    const done = (memo, more = {}) => ({ ...out, ...extra, subtask: "done", memo, ...more });
    const held = /stopped_short/.test(meta.lastResultText ?? "") && meta.lastOk;
    // A close that reached zero took hold of nothing: try the same pick once more, then give up.
    const missed = () => {
      if (this.retries >= 1) return { ...out, subtask: "failed", memo: "the gripper closed on nothing twice" };
      this.retries += 1;
      this.stage = 0;
      return { ...out, memo: "the close reached zero, so nothing is held; trying the pick again" };
    };
    const m = s.model;
    const [bx, by] = s.tray.center;
    // Drop things over the part of the waste box nearest the right arm.
    const dropX = s.wasteBox.center[0];
    const dropY = s.wasteBox.center[1] + s.wasteBox.size[1] / 4;
    const g = cleftGeometry(s);
    const box = boxNames(s);
    const touching = g.orientation;

    // One stroke along the cleft, from its start end to its far end, then back out and over the middle.
    const wipeJob = (reach, strokeIndex, label) => {
      const clear = g.away(g.contact(reach), 60);
      const depth = g.away(g.contact(reach), pressure === "gentle" ? 0 : -4); // normal pressure presses 4 mm in
      const speed = pressure === "gentle" ? 12 : 20;
      const steps = [move("right", g.point(clear, g.startY), touching, 20), move("right", g.point(depth, g.startY), touching, speed)];
      const count = Math.max(1, Math.ceil(Math.abs(g.endY - g.startY) / 25));
      for (let i = 1; i <= count; i += 1) steps.push(move("right", g.point(depth, g.startY + ((g.endY - g.startY) * i) / count), touching, speed));
      steps.push(move("right", g.point(clear, g.endY), touching, 20), move("right", g.point(clear, g.midY), touching, 20));
      return job(`${label} stroke ${strokeIndex + 1}, start end to far end, ${pressure} pressure`, steps, `${label} stroke ${strokeIndex + 1} sent at contact ${g.axis} ${Math.round(depth)}`);
    };

    if (s.flow === "fixed" && ["rough_wipe", "fine_wipe"].includes(meta.subtask.id)) {
      const rough = meta.subtask.id === "rough_wipe";
      const trips = s.limits.fineRoundTrips ?? 3;
      const pending = meta.subtask.remainingWipe;
      if (s.wipeOnly && !rough && pending) {
        if (!pending.id || pending.id !== meta.arms.right.holding) {
          return { ...out, subtask: "failed", say: "I can't continue. The wipe is no longer in my right gripper.", memo: "lost the wipe during the pause" };
        }
        const speed = pressure === "gentle" ? 12 : 20;
        const steps = structuredClone(pending.steps);
        for (const step of steps) {
          const action = step.arms.right;
          action.max_joint_speed_degrees_per_second = Math.min(action.max_joint_speed_degrees_per_second, speed);
        }
        // The stop backed the wipe off the model. Re-enter at the stopped Y
        // before travelling along the groove, never replay completed passes.
        const next = steps[0].arms.right.goal.position_mm;
        if (next[1] !== pending.at[1] && g.coordOf(next) === g.contact(s.wipes.reach)) {
          steps.unshift(move("right", g.point(g.coordOf(next), pending.at[1]), touching, speed));
        }
        return { ...job("Continue the remaining wet wipe passes at " + speed + " deg/s", steps, "resume from the paused position"), resumeWipe: true };
      }
      if (stage > 0) return meta.lastOk
        ? done(rough ? "one sponge stroke complete" : `${trips} continuous round trips complete`)
        : { ...out, subtask: "failed", memo: "the wipe did not complete" };
      return { ...out, ...extra, action: "wipe", wipe: {
        [contactField(s)]: g.contact(rough ? s.sponge.reach : s.wipes.reach), from_y: g.startY, to_y: g.endY,
        ...(rough ? { strokes: 1 } : { round_trips: trips }),
      } };
    }

    switch (meta.subtask.id) {
      case "free": {
        // The rules only know two things: the parking position, and opening or closing a gripper.
        if (stage > 0) return meta.lastOk ? done("request carried out") : { ...out, subtask: "failed", memo: "the job did not complete" };
        const words = meta.subtask.instruction.match(/"([^"]*)"/)?.[1] ?? "";
        const named = [/\bleft\b|左|\bze\b/i.test(words) ? "left" : null, /\bright\b|右|\bran\b/i.test(words) ? "right" : null].filter(Boolean);
        const arms = named.length ? named : ["right", "left"];
        if (/open|张开|打开|松开/i.test(words)) return job("Open the gripper to 50%", arms.map((arm) => grip(arm, OPEN)), "gripper opened");
        if (/close|闭合|合上|夹紧|关闭/i.test(words)) return job("Close the gripper as asked", arms.map((arm) => grip(arm, 0)), "gripper closed");
        if (/home|park|origin|原点|回位|归位|复位/i.test(words)) return job("Return to the parking position as asked", arms.map((arm) => move(arm, s.park[arm], down)), "sent to park");
        return { ...out, subtask: "failed", say: "I can't do that one without the real planner.", memo: "request not understood by the rules" };
      }
      case "left_supply_sponge": {
        const [x, y, top] = spongeSupply(s);
        if (stage === 0) return job("Left arm picks the sponge up from the supplies", [grip("left", OPEN), move("left", [x, y, 110], down), move("left", [x, y, top + 2], down, 20), grip("left", 0), move("left", [x, y, 110], down, 20)], "closed on the sponge at the supplies");
        if (stage === 1 && !(held || meta.arms.left.holding)) return missed();
        if (stage === 1) return job(`Left arm sets the sponge down in the ${box.tray} tray and parks`, [move("left", [bx, by, 110], down), move("left", [bx, by, 58], down, 20), grip("left", OPEN), move("left", [bx, by, 110], down), move("left", s.park.left, down)], `sponge set down in the ${box.tray} tray by the left arm`);
        return meta.lastOk ? done(`sponge is in the ${box.tray} tray; left arm parked and empty`) : { ...out, subtask: "failed", memo: "left placement failed" };
      }
      case "right_pick_sponge":
        if (stage === 0) {
          return job(`Right arm picks the sponge out of the ${box.tray} tray`, [grip("right", OPEN), move("right", [bx, by, 110], down), move("right", [bx, by, s.sponge.size[2] + 2], down, 20), grip("right", 0), move("right", [bx, by, 110], down, 20), move("right", g.hover(s.sponge.reach), touching)], "closed on the sponge and moved to the hover point");
        }
        return held || meta.arms.right.holding ? done("right gripper holds the sponge at the hover point") : missed();
      case "ask_consent":
        if (RE.yes.test(voice) && !RE.no.test(voice)) return done("the user agreed to begin", { consent: true, say: "Thank you. Starting gently." });
        return { ...out, action: "none", memo: "waiting for consent" };
      case "rough_wipe":
        if (stage < s.limits.roughStrokes) return wipeJob(s.sponge.reach, stage, "Rough wipe");
        return done(`${s.limits.roughStrokes} sponge strokes done; arm clear of the model`);
      case "right_discard_sponge":
        if (stage === 0) return job(`Right arm drops the used sponge into the ${box.waste} waste box`, [move("right", [dropX, dropY, 120], down), grip("right", OPEN), move("right", s.park.right, down)], `sponge released over the ${box.waste} box`);
        if (meta.arms.right.holding) return { ...out, subtask: stage > 2 ? "failed" : "continue", memo: "the sponge is still in the gripper; the release did not happen" };
        return done(`sponge is in the ${box.waste} box; right gripper empty`);
      case "left_supply_wipe": {
        const index = Math.min(s.wipes.count - 1, meta.settings.wipesTaken);
        const [x, y, top] = wipePositions(s)[index];
        if (stage === 0) return job(`Left arm picks up wet wipe ${index + 1} from the supplies`, [grip("left", OPEN), move("left", [x, y, 110], down), move("left", [x, y, top + 2], down, 20), grip("left", 0), move("left", [x, y, 110], down, 20)], `closed on wipe ${index + 1} at the supplies`);
        if (stage === 1 && !(held || meta.arms.left.holding)) return missed();
        if (stage === 1) return job(`Left arm sets the wipe down in the ${box.tray} tray and parks`, [move("left", [bx, by, 110], down), move("left", [bx, by, 58], down, 20), grip("left", OPEN), move("left", [bx, by, 110], down), move("left", s.park.left, down)], `wipe ${index + 1} set down in the ${box.tray} tray by the left arm`);
        return meta.lastOk ? done(`wipe ${index + 1} is in the ${box.tray} tray; left arm parked and empty`) : { ...out, subtask: "failed", memo: "left placement failed" };
      }
      case "right_pick_wipe":
        if (stage === 0) {
          return job(`Right arm picks the wet wipe out of the ${box.tray} tray`, [grip("right", OPEN), move("right", [bx, by, 110], down), move("right", [bx, by, s.wipes.top + 2], down, 20), grip("right", 0), move("right", [bx, by, 110], down, 20), move("right", g.hover(s.wipes.reach), touching)], "closed on the wipe and moved to the hover point");
        }
        return held || meta.arms.right.holding ? done("right gripper holds the wet wipe at the hover point") : missed();
      case "fine_wipe":
        if (stage < s.limits.fineStrokes) return wipeJob(s.wipes.reach, stage, "Fine wipe");
        return done(`${s.limits.fineStrokes} wipe strokes done; arm clear of the model, wipe still held`);
      case "right_discard_wipe":
        if (stage === 0) return job(`Right arm drops the used wipe into the ${box.waste} waste box`, [move("right", [dropX, dropY, 120], down), grip("right", OPEN)], `wipe released over the ${box.waste} box`);
        if (meta.arms.right.holding) return { ...out, subtask: stage > 2 ? "failed" : "continue", memo: "the wipe is still in the gripper; the release did not happen" };
        return done(`wipe is in the ${box.waste} box; right gripper empty`);
      case "check": {
        if (stage === 0) return job("Move the right arm out of the camera's view of the cleft, wipe in hand", [move("right", s.park.right, down)], "right arm parked for the check, still holding the wipe");
        const residue = meta.residue ?? 0;
        if (residue < 8) return done(`cleft looks clean (about ${residue}% of the smear left)`, { clean: true, say: "It looks clean now." });
        return done(`still visible: about ${residue}% of the smear`, { clean: false, next: (meta.padLoad ?? 0) > 0.45 ? "new_wipe" : "same_wipe", say: "A little is left. One more gentle pass." });
      }
      case "park":
        if (stage === 0) return job("Both arms return to their parking positions", [move("right", s.park.right, down), move("left", s.park.left, down)], "both arms sent to park");
        if (s.flow === "fixed") {
          if (!meta.lastOk) return { ...out, subtask: "failed", memo: "parking did not complete" };
          return done("both arms parked", { say: meta.residue > 0
            ? "The routine is finished. Some soil is still visible in the groove."
            : "The routine is finished. No soil is visible in the groove." });
        }
        return done("both arms parked", { say: "All done. Everything is put away." });
      default:
        return { ...out, subtask: "failed", memo: `no rule for ${meta.subtask.id}` };
    }
  }
}
