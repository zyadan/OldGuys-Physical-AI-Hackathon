// Voice orchestration. Three paths, as on the whiteboard:
//   emergency  speech fragment -> local keyword match -> robot stop        (no model in the path)
//   normal     finished utterance -> Astra -> plan tools -> executor -> robot
//   feedback   robot events and Astra's replies -> GPT-Live, which speaks them
import { englishReply } from "../web/english.js";
import { CUES, STOP_FILLER, STOP_PATTERN } from "./prompts.js";

const STOP_GLOBAL = new RegExp(STOP_PATTERN.source, "gi");
const CJK = /[\u4e00-\u9fff]/;
const ROBOT_LINE_GAP_MS = 1500;
const ECHO_WINDOW_MS = 2500;
const RECENT_MS = 6000;
const CONSENT_CUE_GAP_MS = 6000;

function isBareStop(text) {
  const rest = text.replace(STOP_GLOBAL, " ").replace(STOP_FILLER, " ").replace(/[\s\p{P}]+/gu, "");
  return rest.length < 2;
}

/** A trailing scrap of an utterance, such as ", please." after a pause in speech. */
function isTrivial(text) {
  const rest = text.replace(/[\s\p{P}]+/gu, " ").trim().toLowerCase();
  return rest === "" || rest === "please" || rest === "thanks" || rest === "thank you" || rest === "谢谢" || rest === "谢谢你";
}

export class Orchestrator {
  #seq = 0;
  #queue = [];
  #busy = false;
  #settleTimer = null;
  #robotLineTimer = null;
  #contextTimer = null;
  #delegationTimer = null;
  #pressureTimer = null;

  constructor({ cfg, exec, robot, brain, hub }) {
    this.cfg = cfg;
    this.exec = exec;
    this.robot = robot;
    this.brain = brain;
    this.hub = hub;
    this.#initVoiceState();
    this.#wireExecutor();
  }

  #initVoiceState() {
    this.utter = { buf: "", scanFrom: 0, reflex: false, lastAt: 0 };
    this.robotLine = { buf: "", lastAt: 0 };
    this.robotRecent = []; // { text, at } for the echo guard
    this.dialogue = [];
    this.pendingDelegation = null;
    this.lastFlush = null; // { at, text, reflex, disposition: "sent" | "unsent" | "local", item }
    this.localReflexFired = false;
    this.lang = this.cfg.control === "plan" ? this.cfg.voiceLang ?? "zh" : "en";
    this.lastConsentCueAt = -Infinity;
    this.pressureAsked = false;
    this.spokenAt = null; // when a line was handed to GPT-Live while it was silent
  }

  async reset() {
    for (const timer of [this.#settleTimer, this.#robotLineTimer, this.#contextTimer, this.#delegationTimer, this.#pressureTimer]) clearTimeout(timer);
    this.#queue = [];
    this.#initVoiceState();
    this.brain.reset();
    this.robot.reset();
    await this.exec.reset();
    this.log("app", "Reset: the scene is restored and the plan cleared");
  }

  // ---- small helpers ---------------------------------------------------------------------------

  #id(prefix) {
    this.#seq += 1;
    return `${prefix}_${this.#seq}`;
  }

  /** Prefer the English version of legacy event messages. */
  log(tag, text, en) {
    this.hub.ui({ t: "log", tag, text: en ?? text, at: Date.now() });
  }

  #pushDialogue(who, text) {
    this.dialogue.push({ who, text });
    if (this.dialogue.length > 24) this.dialogue.shift();
  }

  // ---- speaking --------------------------------------------------------------------------------

  /** A result or progress line. GPT-Live paraphrases it; without GPT-Live the browser reads it out. */
  say(text, delegationId = null) {
    if (!text) return;
    if (this.cfg.control === "harness") text = englishReply(text);
    if (this.hub.liveConnected) {
      this.hub.liveSend({ type: "session.commentary.append", event_id: this.#id("say"), delegation_id: delegationId, content: text });
      this.#markHandedOver();
    } else {
      this.hub.ui({ t: "say", text });
      this.hub.ui({ t: "caption", who: "robot", final: true, text });
      this.#pushDialogue("robot", text);
    }
    this.log("voice", `Asked the voice to say: ${text}`);
  }

  /** Start the "handed over -> first word" stopwatch, but only if the voice is silent right now. */
  #markHandedOver() {
    const now = performance.now();
    this.spokenAt = now - this.robotLine.lastAt > 1000 ? now : null;
  }

  /** A fixed moment: consent, stop acknowledgement, pressure check. */
  cue(name) {
    const cue = this.cfg.cues?.[name] ?? CUES[name];
    const line = cue[this.lang] ?? cue.en;
    if (!this.hub.liveConnected) return this.say(line);
    if (cue.persona) return this.#syncContext(); // the voice model's persona answers this one by itself
    this.hub.liveSend({ type: "session.commentary.append", event_id: this.#id("cue"), delegation_id: null, content: line });
    this.#markHandedOver();
    this.log("voice", `Fixed cue (${name}): ${line}`);
  }

  /** Silent state for GPT-Live, so it can answer "how much longer" without a round trip. Coalesced. */
  #syncContext() {
    if (!this.hub.liveConnected) return;
    clearTimeout(this.#contextTimer);
    this.#contextTimer = setTimeout(() => {
      this.hub.liveSend({ type: "session.thinking.append", event_id: this.#id("ctx"), delegation_id: null, content: this.exec.summary() });
    }, 400);
  }

  // ---- executor events ---------------------------------------------------------------------------

  #wireExecutor() {
    const { exec, robot, hub } = this;
    exec.on("state", (state) => hub.ui({ t: "state", state }));
    let robotStateQueued = false;
    robot.on("state", () => {
      if (robotStateQueued) return;
      robotStateQueued = true;
      setTimeout(() => {
        robotStateQueued = false;
        hub.ui({ t: "state", state: exec.uiState() });
      }, 60);
    });
    robot.on("move", (move) => hub.ui({ t: "move", ...move }));
    robot.on("halt", (halt) => hub.ui({ t: "halt", ...halt }));
    robot.on("error_note", (text) => this.log("error", text));

    exec.on("skill_start", ({ step }) => {
      this.log("robot", `Start ${step.skill}${step.lane !== undefined ? ` lane ${step.lane}` : ""}${step.skill === "wipe" ? ` (pressure ${step.pressure})` : ""}`);
      if (step.skill === "pick_pad") this.pressureAsked = false;
      if (step.skill === "wipe" && !this.pressureAsked) {
        this.pressureAsked = true;
        clearTimeout(this.#pressureTimer);
        this.#pressureTimer = setTimeout(() => {
          if (exec.phase === "running" && exec.current?.skill === "wipe") this.cue("pressureCheck");
        }, 1200 / (robot.speed ?? 1));
      }
      this.#syncContext();
    });
    exec.on("skill_end", ({ step, result }) => {
      this.log("robot", `Finished ${step.skill}: ${result.detail}`);
      this.#syncContext();
    });
    exec.on("consent_needed", () => {
      const now = performance.now();
      this.log("robot", "At the waiting position; nothing touches until the user agrees");
      if (now - this.lastConsentCueAt > CONSENT_CUE_GAP_MS) {
        this.lastConsentCueAt = now;
        this.cue("consent");
      }
      this.#syncContext();
    });
    exec.on("paused", ({ by, during, stopMs }) => {
      this.log("robot", `Paused (by ${by === "reflex" ? "a stop word or the stop button" : by}${during ? `, during ${during}` : ""})${by === "reflex" ? ` · stop took ${stopMs} ms` : ""}`);
      this.#syncContext();
    });
    exec.on("resumed", () => {
      this.log("robot", "Resumed");
      this.#syncContext();
    });
    exec.on("plan_finished", ({ last }) => {
      this.log("robot", `The plan has run (last step: ${last}); the planner decides what is next`);
      this.#enqueue({ kind: "robot", event: "plan_finished", detail: `last skill: ${last}` });
    });
    exec.on("skill_failed", ({ step, result }) => {
      this.log("robot", `Failed ${step.skill}: ${result.detail}`);
      this.#enqueue({ kind: "robot", event: "skill_failed", detail: `${step.skill}: ${result.detail}` });
    });
  }

  // ---- input: GPT-Live events relayed from the browser's data channel ----------------------------

  onLiveEvent(event) {
    switch (event?.type) {
      case "session.input_transcript.delta":
        this.#userDelta(String(event.delta ?? ""));
        break;
      case "session.output_transcript.delta":
        this.#robotDelta(String(event.delta ?? ""));
        break;
      case "session.delegation.created":
        if (!event.delegation?.target || event.delegation.target === "client") this.#onDelegation(event.delegation?.id);
        break;
      case "session.started":
        this.log("live", `Session started ${event.session?.id ?? ""}`);
        this.#syncContext();
        break;
      case "session.closed":
        this.log("live", `Session ended${event.usage?.seconds !== undefined ? `, ${event.usage.seconds} s` : ""}`);
        break;
      case "error":
        this.log("error", `GPT-Live: ${event.error?.code ?? ""} ${event.error?.message ?? JSON.stringify(event.error ?? event)}`);
        break;
      default:
        break; // acknowledgements and usage updates
    }
  }

  #userDelta(delta) {
    if (!delta) return;
    const utter = this.utter;
    utter.buf += delta;
    utter.lastAt = performance.now();
    this.hub.ui({ t: "caption", who: "user", delta });
    this.#scanReflex();
    this.#armSettle(this.pendingDelegation ? Math.min(350, this.cfg.utterSettleMs) : this.cfg.utterSettleMs);
  }

  #robotDelta(delta) {
    if (!delta) return;
    const now = performance.now();
    if (this.spokenAt !== null) {
      // First words after we handed GPT-Live a line: roughly how long the user waited to hear it.
      this.hub.ui({ t: "metric", kind: "voice", ms: Math.round(now - this.spokenAt) });
      this.spokenAt = null;
    }
    this.robotLine.buf += delta;
    this.robotLine.lastAt = now;
    this.robotRecent.push({ text: delta, at: now });
    while (this.robotRecent.length && now - this.robotRecent[0].at > ECHO_WINDOW_MS) this.robotRecent.shift();
    this.hub.ui({ t: "caption", who: "robot", delta });
    clearTimeout(this.#robotLineTimer);
    this.#robotLineTimer = setTimeout(() => this.#flushRobotLine(), ROBOT_LINE_GAP_MS);
  }

  #flushRobotLine() {
    clearTimeout(this.#robotLineTimer);
    const text = this.robotLine.buf.trim();
    this.robotLine.buf = "";
    if (!text) return;
    this.#pushDialogue("robot", text);
    this.hub.ui({ t: "caption", who: "robot", final: true, text });
  }

  #armSettle(ms) {
    clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => this.#flushUtterance(), ms);
  }

  // ---- emergency path --------------------------------------------------------------------------

  #robotJustSaidStopWord() {
    const now = performance.now();
    const recent = this.robotRecent.filter((entry) => now - entry.at <= ECHO_WINDOW_MS).map((entry) => entry.text).join("");
    return STOP_PATTERN.test(recent);
  }

  #scanReflex() {
    const utter = this.utter;
    const match = STOP_PATTERN.exec(utter.buf.slice(utter.scanFrom));
    if (!match) return;
    utter.scanFrom = utter.buf.length; // the same words never fire twice
    if (this.#robotJustSaidStopWord()) {
      this.log("reflex", `Ignoring "${match[0]}": the robot said that word itself, not the user`);
      return;
    }
    if (this.reflexStop(match[0], "voice")) utter.reflex = true;
  }

  /** Halt now. Returns true when there was something to halt. */
  reflexStop(word, source) {
    if (!this.exec.isActive()) {
      if (source === "button") this.log("reflex", `Stop pressed, but nothing is moving (phase ${this.exec.phase})`);
      return false;
    }
    const detectedAt = performance.now();
    const stopping = this.exec.pause("reflex");
    this.hub.ui({ t: "say_cancel" });
    if (source !== "button") this.cue("reflexStop");
    stopping.then((result) => {
      const ms = result?.stopMs ?? Math.round(performance.now() - detectedAt);
      this.hub.ui({ t: "metric", kind: "reflex", word, source, ms });
      this.log("reflex", `Heard "${word}" (${source === "button" ? "button" : source === "typed" ? "typed" : "voice"}) → still after ${ms} ms. No model is involved on this path`);
    });
    return true;
  }

  // ---- normal path -----------------------------------------------------------------------------

  #flushUtterance() {
    clearTimeout(this.#settleTimer);
    const utter = this.utter;
    const text = utter.buf.trim();
    const item = { text, reflex: utter.reflex, at: utter.lastAt };
    this.utter = { buf: "", scanFrom: 0, reflex: false, lastAt: 0 };
    if (!text) return;
    this.hub.ui({ t: "caption", who: "user", final: true, text });
    this.#handleUtterance(item.text, { src: "voice", reflex: item.reflex, at: item.at });
  }

  #handleUtterance(text, { src, reflex, at, force = false }) {
    if (this.cfg.control === "plan") {
      if (CJK.test(text)) this.lang = "zh";
      else if (/[a-z]{2}/i.test(text)) this.lang = "en";
    }
    this.#pushDialogue("user", text);
    const delegationId = this.pendingDelegation;
    this.pendingDelegation = null;
    clearTimeout(this.#delegationTimer);
    const now = performance.now();

    // A pain report also requests a lighter touch in the wipe simulation.
    // The immediate stop already ran, irrespective of the planner response.
    const painReport = this.cfg.wipeOnly && /\b(?:ouch|hurts?|hurting|painful|too hard|too rough)\b/i.test(text);
    if (reflex && isBareStop(text) && !painReport) {
      // Nothing beyond "stop": already handled locally, no need to ask the planner.
      this.lastFlush = { at: now, text, reflex, disposition: "local" };
      if (delegationId) this.#answerDelegationSilently(delegationId);
      return;
    }
    if (!force && isTrivial(text)) {
      this.lastFlush = { at: now, text, reflex, disposition: "local" };
      if (delegationId) this.#answerDelegationSilently(delegationId);
      return;
    }
    const trigger = this.cfg.brainTrigger;
    const send =
      force || Boolean(delegationId) || trigger === "all" || (trigger === "smart" && (this.exec.missionActive() || !this.hub.liveConnected));
    if (!send) {
      this.lastFlush = { at: now, text, reflex, disposition: "unsent" };
      return;
    }
    const item = { kind: "user", text, reflex, src, at, delegationId, replied: false };
    this.lastFlush = { at: now, text, reflex, disposition: "sent", item };
    this.#enqueue(item);
  }

  #answerDelegationSilently(delegationId) {
    this.hub.liveSend({ type: "session.thinking.append", event_id: this.#id("ctx"), delegation_id: delegationId, content: this.exec.summary() });
  }

  #onDelegation(delegationId) {
    if (!delegationId) return;
    const now = performance.now();
    this.log("live", "GPT-Live judged that this needs the robot and handed it to the backend");
    if (this.utter.buf.trim()) {
      this.pendingDelegation = delegationId;
      this.#armSettle(Math.min(350, this.cfg.utterSettleMs));
      return;
    }
    const last = this.lastFlush;
    if (last && now - last.at < RECENT_MS) {
      if (last.disposition === "unsent") {
        const item = { kind: "user", text: last.text, reflex: last.reflex, src: "voice", at: last.at, delegationId, replied: false };
        this.lastFlush = { ...last, disposition: "sent", item };
        this.#enqueue(item);
        return;
      }
      if (last.disposition === "sent" && !last.item.replied && !last.item.delegationId) {
        last.item.delegationId = delegationId; // the turn in flight will answer under this id
        return;
      }
      // Handled locally, already answered, or a second delegation for the same words.
      this.#answerDelegationSilently(delegationId);
      return;
    }
    // The transcript has not arrived yet. Hold the id for it, but do not leave GPT-Live waiting forever.
    this.pendingDelegation = delegationId;
    clearTimeout(this.#delegationTimer);
    this.#delegationTimer = setTimeout(() => {
      if (this.pendingDelegation !== delegationId) return;
      this.pendingDelegation = null;
      this.hub.liveSend({
        type: "session.thinking.append",
        event_id: this.#id("ctx"),
        delegation_id: delegationId,
        content: "The backend did not catch a request. If the user asked for something, ask them to say it again.",
      });
    }, 4000);
  }

  // ---- input: typed text and the browser's own speech recognition ---------------------------------

  onTyped(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return;
    this.hub.ui({ t: "caption", who: "user", final: true, text, src: "typed" });
    const match = STOP_PATTERN.exec(text);
    const reflex = match ? this.reflexStop(match[0], "typed") : false;
    if (this.hub.liveConnected) {
      this.hub.liveSend({ type: "session.thinking.append", event_id: this.#id("ctx"), delegation_id: null, content: `The user typed: "${text.slice(0, 300)}".` });
    }
    this.#handleUtterance(text, { src: "typed", reflex, at: performance.now(), force: true });
  }

  onLocalSpeech({ interim, final }) {
    if (typeof interim === "string" && interim) {
      this.hub.ui({ t: "caption", who: "user", interim });
      if (!this.localReflexFired) {
        const match = STOP_PATTERN.exec(interim);
        if (match && this.reflexStop(match[0], "voice")) this.localReflexFired = true;
      }
    }
    if (typeof final === "string" && final.trim()) {
      const text = final.trim();
      let reflex = this.localReflexFired;
      this.localReflexFired = false;
      if (!reflex) {
        const match = STOP_PATTERN.exec(text);
        if (match) reflex = this.reflexStop(match[0], "voice");
      }
      this.hub.ui({ t: "caption", who: "user", final: true, text });
      this.#handleUtterance(text, { src: "voice", reflex, at: performance.now(), force: true });
    }
  }

  // ---- planner queue: one turn at a time, inputs that pile up are merged ---------------------------

  #enqueue(item) {
    this.#queue.push(item);
    this.#pump();
  }

  async #pump() {
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (this.#queue.length) {
        const batch = this.#queue.splice(0);
        await this.#turn(batch);
      }
    } finally {
      this.#busy = false;
    }
  }

  get busy() {
    return this.#busy || this.#queue.length > 0 || Boolean(this.utter.buf.trim() || this.pendingDelegation);
  }

  /** Resolves when the planner has nothing left to do. For tests. */
  async idle() {
    while (this.#busy || this.#queue.length) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  async #turn(batch) {
    const heardAt = Math.min(...batch.filter((item) => item.kind === "user").map((item) => item.at), Infinity);
    const context = {
      inputs: batch,
      dialogue: this.dialogue.slice(-8),
      state: this.exec.snapshot(),
      frames: this.cfg.astraImages === "none" ? null : this.robot.frames(),
      voiceFrontEnd: this.hub.liveConnected ? "live" : "none",
    };
    const what = batch.map((item) => (item.kind === "user" ? `"${item.text}"` : item.event)).join(" + ");
    this.hub.ui({ t: "brain", status: "thinking", what });
    const startedAt = performance.now();
    let result;
    try {
      result = await this.brain.turn(context);
    } catch (error) {
      this.hub.ui({ t: "brain", status: "error" });
      this.log("error", `Planner (${this.brain.name}) error: ${error?.status ?? ""} ${error?.message ?? error}`);
      for (const tool of error?.toolsRun ?? []) this.log("tool", `${tool.name}(${JSON.stringify(tool.args)}) -> ${tool.note}`);
      if (batch.some((item) => item.kind === "user")) this.cue("brainError");
      for (const item of batch) item.replied = true;
      return;
    }
    const totalMs = Math.round(performance.now() - startedAt);
    const sinceHeardMs = Number.isFinite(heardAt) ? Math.round(performance.now() - heardAt) : null;
    for (const tool of result.tools) this.log("tool", `${tool.name} ${JSON.stringify(tool.args)} → ${tool.ok ? "" : "refused: "}${tool.note}`);

    const delegationId = batch.find((item) => item.delegationId)?.delegationId ?? null;
    if (result.say) this.say(result.say, delegationId);
    else if (delegationId) this.#answerDelegationSilently(delegationId);
    for (const item of batch) item.replied = true;

    this.hub.ui({ t: "brain", status: "idle" });
    this.hub.ui({
      t: "metric",
      kind: "brain",
      what,
      ms: totalMs,
      modelMs: result.modelMs,
      sinceHeardMs,
      tools: result.tools.map((tool) => tool.name),
      say: result.say,
    });
    this.log("brain", `${what} → ${result.tools.map((tool) => tool.name).join(", ") || result.note || "no change"}, ${totalMs} ms${result.say ? "" : " (nothing said)"}`);
  }
}
