// Browser side: microphone and speaker over WebRTC to GPT-Live, the event relay to our server,
// and the console UI. No API key ever reaches this file.
import { englishDetail, englishInput, englishReply } from "./english.js";
import { createPlannerPicker } from "./planner.js";
import { createSim } from "./sim.js";
import { createFlow } from "./flow.js";

// Reloading on a mode change also drops the old tab's audio, camera loops and 3D polling.
const simPage = new URLSearchParams(location.search).get("mode") === "sim";
const backend = simPage ? "/sim" : "";
const planner = createPlannerPicker(backend);
const modeButtons = $("modes").querySelectorAll("button");
let requestedMode = null;

function $(id) { return document.getElementById(id); }
function updateModes() {
  const active = info.robot === "standin" ? "sim" : info.robot === "rua" ? "real" : null;
  const busy = ["running", "waiting_consent"].includes(lastState?.phase) || lastState?.executing || lastState?.thinking ||
    lastState?.answering || connectBusy || lastStatus.busy || $("release").disabled || releaseArmed;
  const voiceBusy = info.live || live.peer || local.on;
  const offline = socket?.readyState !== WebSocket.OPEN;
  planner.update(info, offline ? "Waiting for the server" :
    busy || lastState?.phase === "paused" || requestedMode ? "Finish or reset the task before changing the planner" :
    voiceBusy ? "End voice before changing the planner" : "");
  for (const button of modeButtons) {
    const current = button.dataset.mode === active;
    button.setAttribute("aria-pressed", String(current));
    button.disabled = !!(current || !info.canSwitch || busy || voiceBusy || requestedMode || offline);
    button.title = current ? "Current mode in this tab" : !info.canSwitch ? "Simulation-only server" :
      busy ? "Stop the task and wait for the arms to settle before switching" :
      voiceBusy ? "End the voice session before switching" : "Switch this tab only. Other tabs keep their own mode.";
  }
}
for (const button of modeButtons) button.addEventListener("click", () => {
  requestedMode = button.dataset.mode;
  updateModes();
  send({ t: "switch_mode" });
});

const sim = createSim($("sim"));
const flow = createFlow($("flow"));
// Voice can be switched off: no microphone, no spoken replies, the request is typed. Everything else is the same.
// The server's VOICE setting is the default; the switch on the page remembers the user's own choice.
let voiceOn = localStorage.getItem("dignity.voice") !== "off";
let arms3d = null; // the 3D view of both arms, once its model files have loaded
let lastStatus = {};

let info = { hasKey: false, live: false };
let lastState = null;
let socket = null;
let autoConnectTried = false;

// ---- server link -------------------------------------------------------------------------------

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function connectSocket() {
  socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${backend}/ws`);
  socket.addEventListener("message", ({ data }) => handle(JSON.parse(data)));
  socket.addEventListener("close", () => {
    requestedMode = null;
    updateModes();
    setStatus("Lost the link to the local server. Reconnecting…", true);
    setTimeout(connectSocket, 1000);
  });
  socket.addEventListener("open", () => {
    setStatus("");
    if (live.ready) send({ t: "live_status", connected: true });
  });
}

function handle(message) {
  switch (message.t) {
    case "mode_ready":
      if (requestedMode && message.mode === requestedMode) location.replace(message.mode === "sim" ? "/?mode=sim" : "/");
      break;
    case "mode_blocked":
      requestedMode = null;
      updateModes();
      setStatus("Finish the current action and end voice before switching modes.", true);
      break;
    case "hello":
      if (simPage && message.info.robot !== "standin") {
        socket.close();
        return;
      }
      if (!simPage && message.info.robot === "standin") {
        location.replace("/?mode=sim");
        return;
      }
      info = message.info;
      renderInfo();
      startConsole();
      if (info.voice === false) voiceOn = false;
      applyVoiceSwitch();
      // A reconnect can reach a new process. Rebuild from its snapshot even when
      // the history is empty, or when a reset was requested in another tab.
      $("captions").replaceChildren();
      bubbles.user = bubbles.robot = null;
      $("log").replaceChildren();
      for (const id of ["m-reflex", "m-heard", "m-voice"]) $(id).textContent = "—";
      for (const task of message.state?.tasks ?? []) titles[task.id] = task.titleEn ?? task.title;
      resetSteps(message.state?.steps ?? []);
      if (message.state?.scene) sim.setScene(message.state.scene, message.state.layout);
      if (message.frames) handle({ t: "frames", frames: message.frames });
      renderState(message.state);
      message.history?.forEach(handle);
      // http://localhost:8787/?autoconnect starts the voice session without a click (the microphone
      // permission must already be granted for this page).
      if (!simPage && !autoConnectTried && new URLSearchParams(location.search).has("autoconnect") && info.hasKey && voiceOn) {
        autoConnectTried = true;
        live.connect();
      }
      break;
    case "info":
      info = message.info;
      renderInfo();
      break;
    case "state":
      renderState(message.state);
      break;
    case "arms":
      sim.update({ arms: message.arms, world: message.world });
      arms3d?.update(message.arms, message.world);
      if (info.robot === "standin") renderSimArms(message.arms);
      renderWipeProgress(message.world);
      break;
    case "frames":
      // On real arms the three pictures are live (see startCameras); these stills are what a step was sent.
      if (info.liveCameras) break;
      for (const name of ["left", "mid", "right"]) if (message.frames[name]) $(`cam-${name}`).src = `data:image/jpeg;base64,${message.frames[name]}`;
      break;
    case "step":
      addStep(message.step);
      break;
    case "caption":
      caption(message);
      break;
    case "log":
      addLog(message);
      break;
    case "metric":
      renderMetric(message);
      break;
    case "brain":
      break; // the harness reports its own thinking through the state
    case "say":
      speakLocally(englishReply(message.text));
      break;
    case "say_cancel":
      window.speechSynthesis?.cancel();
      break;
    case "live_send":
      live.send(message.event);
      break;
    default:
      break;
  }
}

// ---- rendering -----------------------------------------------------------------------------------

function renderInfo() {
  updateModes();
  $("pill-robot").hidden = Boolean(info.canSwitch);
  const voice = $("pill-voice");
  voice.textContent = !voiceOn ? "Voice: off" : live.ready ? `Voice: GPT-Live, full duplex${live.seconds ? ` · ${live.seconds} s` : ""}` : local.on ? "Voice: browser stand-in" : info.live ? "Voice: connected in another page" : "Voice: not connected";
  voice.classList.toggle("on", voiceOn && (live.ready || local.on || Boolean(info.live)));
  renderFlow();
  $("pill-robot").textContent = `Arms: ${info.robot === "standin" ? "simulated (RUA job format)" : info.robot === "rua" ? "real, through RUA" : info.robot ?? "…"}`;
  $("live-toggle").disabled = !info.hasKey && !live.ready;
  $("live-toggle").title = info.hasKey ? "" : "GPT-Live is unavailable in this mode. Type or use the browser voice.";
}

// ---- connection panel, arm read-outs, live cameras ------------------------------------------------

const MODE_LABEL = { holding: "powered · holding", moving: "moving", disabled: "motors off", faulted: "fault", disconnected: "not connected", reconnected: "reconnected · motors off", missing: "not in RUA" };
const MODE_CLASS = { holding: "ok", moving: "ok", disabled: "warn", reconnected: "warn", faulted: "bad", disconnected: "bad", missing: "bad" };
const CAM_LABEL = { left: "Left wrist cam", mid: "Overview cam", right: "Right wrist cam" };
const cameraLive = { left: false, mid: false, right: false };
let consoleStarted = false;

function chip(id, state, text) {
  const el = $(id);
  el.className = `chip ${state}`;
  if (text) el.textContent = englishDetail(text);
}

function armBox(side, cls, mode, numbers) {
  const box = $(`a-${side}`);
  box.className = `armbox ${cls}`;
  box.querySelector(".mode").textContent = englishDetail(mode);
  box.querySelector(".num").textContent = englishDetail(numbers, "Check the controller for details");
}

const xyz = (p) => (Array.isArray(p) ? `[${p.map((v) => Math.round(v)).join(", ")}] mm` : "");
const grip = (g) => (typeof g === "number" ? `gripper ${Math.round(g * 100)}%` : "");

function renderSimArms(arms) {
  for (const side of ["left", "right"]) {
    const arm = arms?.[side];
    if (arm) armBox(side, arm.moving ? "moving" : "", arm.moving ? "Moving" : "", [xyz(arm.pos), grip(arm.gripper)].filter(Boolean).join(" · "));
  }
}

function renderRobotStatus(status) {
  if (status.simulated) {
    chip("c-server", "ok", "Simulation");
    for (const id of ["c-controller", "c-cam-left", "c-cam-mid", "c-cam-right"]) $(id).hidden = true;
    $("connect").hidden = true;
    return;
  }
  chip("c-server", status.server ? "ok" : "bad", status.server ? "RUA server online" : "RUA server not answering");
  const controllerUp = status.controller === "online" || status.controller === "unmanaged";
  chip("c-controller", controllerUp ? "ok" : "bad", `Controller ${controllerUp ? "connected" : status.server ? "not connected" : "unknown"}`);
  $("c-controller").title = status.controller ? `RUA reports: ${englishDetail(status.controller)}` : "";
  for (const camera of status.cameras ?? []) {
    const ok = cameraLive[camera.slot] && camera.available;
    chip(`c-cam-${camera.slot}`, ok ? "ok" : cameraLive[camera.slot] || camera.available ? "warn" : "bad", `${CAM_LABEL[camera.slot]}${ok ? "" : cameraLive[camera.slot] ? " · not reaching RUA" : camera.available ? " · no preview picture" : " · no picture"}`);
    $(`c-cam-${camera.slot}`).title = camera.name ? `Name in RUA: ${englishDetail(camera.name)}` : "This camera is not set in .env";
  }
  for (const arm of status.arms ?? []) {
    // Without a controller RUA shows the arms as faulted ("no feedback yet"); that is the controller, not the arm.
    const waiting = !controllerUp && arm.mode === "faulted";
    // A fault can be reported while the arm still holds (a servo running hot): show it on the box, not in a tooltip.
    // The same for RUA's protection (an arm switched on folded onto itself holds but refuses every move).
    const blocked = !waiting && !arm.fault && arm.trip ? `${arm.trip}. Motors off, lift the gripper away from the base by hand, then Connect` : "";
    const trouble = !waiting && arm.fault ? String(arm.fault) : blocked;
    armBox(
      arm.side,
      waiting ? "warn" : trouble ? "bad" : MODE_CLASS[arm.mode] ?? "warn",
      `${arm.name} · ${waiting ? "waiting for the controller" : MODE_LABEL[arm.mode] ?? arm.mode}${blocked ? " · WILL NOT MOVE" : trouble ? " · FAULT" : ""}`,
      waiting ? "" : trouble ? trouble : [xyz(arm.toolMm), grip(arm.gripper)].filter(Boolean).join(" · "),
    );
    $(`a-${arm.side}`).title = [arm.fault ? `Fault: ${englishDetail(arm.fault)}` : "", arm.jointsDeg ? `Joint angles (deg): ${arm.jointsDeg.join(", ")}` : ""].filter(Boolean).join("\n");
  }
  const allGood = status.server && controllerUp && (status.arms ?? []).every((arm) => ["holding", "moving"].includes(arm.mode) && !arm.trip) && (status.cameras ?? []).every((camera) => !camera.name || camera.available);
  const button = $("connect");
  button.hidden = false;
  button.disabled = Boolean(status.busy) || connectBusy;
  button.textContent = status.busy || connectBusy ? "Connecting…" : allGood ? "Check connection again" : "Connect arms and cameras";
  button.classList.toggle("primary", !allGood);
  // Motors off is offered whenever an arm has its motors on.
  $("release").hidden = !(status.arms ?? []).some((arm) => ["holding", "moving"].includes(arm.mode));
}

function renderFlow() {
  flow.update({ info, status: lastStatus, state: lastState ?? {}, voice: { off: !voiceOn, live: voiceOn && (live.ready || Boolean(info.live)), local: voiceOn && local.on }, cams: cameraLive });
}

async function pollStatus() {
  try {
    lastStatus = await (await fetch(backend + "/api/robot/status", { cache: "no-store" })).json();
    renderRobotStatus(lastStatus);
    updateModes();
    renderFlow();
  } catch {
    chip("c-server", "bad", "Local server not answering");
  }
}

let connectBusy = false;
async function connectRobot() {
  const message = $("conn-msg");
  connectBusy = true;
  updateModes();
  $("connect").disabled = true;
  $("connect").textContent = "Connecting…";
  message.hidden = true;
  try {
    const report = await (await fetch(backend + "/api/robot/prepare", { method: "POST" })).json();
    message.hidden = false;
    message.classList.toggle("fine", Boolean(report.ok));
    message.textContent = report.ok ? "Arms and cameras are ready." : englishDetail((report.problems ?? [report.error ?? "Could not connect"]).join("\n"), "Connection failed. Check the controller.");
  } catch (error) {
    message.hidden = false;
    message.classList.remove("fine");
    message.textContent = `The connect request failed: ${englishDetail(error.message)}`;
  } finally {
    connectBusy = false;
    pollStatus();
  }
}

/** Live pictures: each camera fetches its next frame as soon as the last one is shown. */
function startCameras() {
  for (const slot of ["left", "mid", "right"]) {
    const img = $(`cam-${slot}`);
    const figure = $(`fig-${slot}`);
    let shown = null;
    const next = async () => {
      let ok = false;
      if (!document.hidden) {
        try {
          const response = await fetch(`${backend}/api/camera/${slot}`, { cache: "no-store" });
          if (response.ok) {
            const url = URL.createObjectURL(await response.blob());
            img.src = url;
            if (shown) URL.revokeObjectURL(shown);
            shown = url;
            ok = true;
          }
        } catch {
          /* shown as no picture below */
        }
        cameraLive[slot] = ok;
        figure.classList.toggle("dead", !ok);
      }
      setTimeout(next, ok ? 150 : 1000);
    };
    next();
  }
}

function showView(id) {
  for (const button of $("view-tabs").querySelectorAll("button")) button.classList.toggle("on", button.dataset.view === id);
  for (const view of ["v3d", "vtop", "vflow"]) $(view).hidden = view !== id;
}
$("view-tabs").addEventListener("click", (event) => {
  const id = event.target.closest("button")?.dataset.view;
  if (id) showView(id);
});

function startConsole() {
  if (consoleStarted) return;
  consoleStarted = true;
  if (info.robot === "standin") {
    $("v3d").closest(".scene").classList.add("simulated");
    renderRobotStatus({ simulated: true });
  }
  pollStatus();
  setInterval(pollStatus, 2000);
  if (info.liveCameras) startCameras();
  // three.js and the arm models are local; without them the page still works, minus this view.
  const cameras = info.robot === "standin" ? { mid: $("d405"), left: $("wrist-left"), right: $("wrist-right") } : null;
  import("./arms3d.js")
    .then(({ startArms3d }) => startArms3d($("arms3d"), $("arms3d-note"), backend, cameras))
    .then((view) => {
      arms3d = view;
      if (!view) return showView("vtop");
      window.__arms3d = view;
      view.update(lastState?.arms, lastState?.world);
      if (view.focus) {
        const overview = cameras.mid;
        const dialog = $("d405-dialog");
        const preview = $("d405-preview");
        const big = $("d405-large").getContext("2d");
        preview.hidden = false;
        $("cam-mid").hidden = true;
        preview.addEventListener("click", () => {
          big.drawImage(overview, 0, 0);
          dialog.showModal();
        });
        $("d405-close").addEventListener("click", () => dialog.close());
        overview.addEventListener("frame", () => {
          if (dialog.open) big.drawImage(overview, 0, 0);
        });
        const buttons = $("viewpoints").querySelectorAll("button");
        $("viewpoints").hidden = false;
        const select = (key) => {
          for (const button of buttons) button.setAttribute("aria-pressed", String(key === button.dataset.focus));
          view.focus(key);
        };
        for (const button of buttons) button.addEventListener("click", () => select(button.dataset.focus));
        select("station");
      }
    })
    .catch((error) => {
      $("arms3d-note").textContent = `The 3D view could not start: ${englishDetail(error?.message ?? error)}`;
      showView("vtop");
    });
  const real = info.robot === "rua";
  $("view-3d").textContent = real ? "Arms 3D (live)" : "Arms 3D (simulated)";
  $("inject-pick").hidden = real;
  $("reset").textContent = real ? "Reset task" : "Reset scene";
}

const PHASE_LABEL = { idle: "Idle", running: "Running", waiting_consent: "Waiting for consent", paused: "Paused", done: "Done" };
const PAUSED_BY = { reflex: "a stop word", planner: "the planner chose to hold", failure: "a step failed and needs a person", error: "a model or robot error" };
const titles = {};

function planRows(tasks) {
  if (!tasks[0]?.stage) return tasks;
  const rows = [];
  for (const task of tasks) {
    const row = rows[task.stage - 1] ??= { titleEn: task.stageTitle, status: "done", steps: 0, ms: 0 };
    if (task.status === "failed" || task.status === "active" || (task.status === "pending" && row.status === "done")) row.status = task.status;
    row.steps += task.steps;
    row.ms += task.ms;
  }
  return rows;
}

function renderWipeProgress(world) {
  const state = lastState;
  if (!state?.scene?.wipeOnly || state.phase !== "running" || !world?.contact || !Number.isInteger(world.wipePasses)) return;
  const total = 2 * (state.scene.limits?.fineRoundTrips ?? 3);
  const text = `Wet wipe · ${world.wipePasses} of ${total} passes complete · ${state.settings.pressure} pressure`;
  if ($("now").textContent !== text) $("now").textContent = text;
}

function renderState(state) {
  if (!state) return;
  lastState = state;
  const fixed = Boolean(state.tasks?.[0]?.stage);
  const wipeOnly = Boolean(state.scene?.wipeOnly);
  $("plan-title").textContent = !fixed ? "Subtasks" : wipeOnly ? "V4 · Wet wipe only" : "V4 · Six-step routine";
  if (info.robot === "standin") renderSimArms(state.arms);
  updateModes();
  for (const task of state.tasks ?? []) titles[task.id] = task.titleEn ?? task.title;
  sim.update({ arms: state.arms, world: state.world, status: { phase: state.phase } });
  arms3d?.update(state.arms, state.world);
  renderFlow();

  const phase = $("phase");
  phase.textContent = PHASE_LABEL[state.phase] ?? state.phase;
  phase.title = state.phase === "idle" ? "No task is running. Check Connection for arm status." : "";
  phase.className = `pill phase ${state.phase}`;
  const badge = $("badge");
  badge.hidden = !(state.phase === "paused" || state.phase === "waiting_consent");
  badge.className = `badge ${state.phase === "waiting_consent" ? "consent" : ""}`;
  badge.textContent = state.phase === "paused" ? `Paused · ${PAUSED_BY[state.pausedBy] ?? state.pausedBy ?? ""}` : "Waiting for the user to say yes";

  // One line that says what is happening right now.
  const now = $("now");
  const current = state.tasks?.[state.cursor];
  let text = "";
  now.className = "now";
  if (state.answering) {
    text = `${state.executing ? "The arm keeps moving" : "The planner keeps thinking about the next step"} while I check your request…`;
    now.classList.add("thinking-now");
  } else if (state.thinking) {
    text = `Planning${current && state.phase !== "idle" ? ` (${current.titleEn ?? current.title})` : ""}…`;
    now.classList.add("thinking-now");
  } else if (state.executing) {
    text = info.robot === "standin" ? state.executing : `RUA is running: ${state.executing}`;
  } else if (state.phase === "running") {
    text = current?.titleEn ?? current?.title ?? "Running";
  } else if (state.phase === "paused") {
    text = `Paused (${PAUSED_BY[state.pausedBy] ?? state.pausedBy}). It goes on only when you say "continue".`;
    now.classList.add("paused-now");
  } else if (state.phase === "waiting_consent") {
    text = "The sponge is next to the model and has not touched it. Waiting for the user to agree.";
  } else if (state.phase === "done") {
    text = state.free ? `Done: ${state.free}` : fixed ? (state.tasks.every((task) => task.status === "done") ? (wipeOnly ? "V4 complete · All three steps finished." : "V4 complete · All six steps finished.") : "V4 ended early.") : `Routine finished: ${state.verdict === "clean" ? "judged clean from the images" : `check result ${state.verdict ?? "none"}`}, ${state.round} round${state.round === 1 ? "" : "s"}.`;
  }
  now.hidden = !text;
  now.textContent = englishDetail(text);
  renderWipeProgress(state.world);

  const plan = $("plan");
  plan.replaceChildren();
  planRows(state.tasks ?? []).forEach((task, index) => {
    const li = document.createElement("li");
    const active = task.status === "active" && state.phase !== "idle";
    li.className = task.status === "done" ? "done" : task.status === "failed" ? "done failed" : active ? "current" : "";
    const mark = document.createElement("span");
    mark.className = "mark";
    mark.textContent = task.status === "done" ? "✓" : task.status === "failed" ? "✗" : active ? "▶" : "·";
    const body = document.createElement("span");
    body.textContent = `${index + 1}. ${englishDetail(task.titleEn ?? task.title)}`;
    li.append(mark, body);
    if (task.steps) {
      const small = document.createElement("small");
      small.title = `${task.steps} step${task.steps === 1 ? "" : "s"}`;
      small.textContent = `${(task.ms / 1000).toFixed(1)} s`;
      li.append(small);
    }
    plan.append(li);
    if (active) li.scrollIntoView({ block: "nearest" });
  });

  const facts = $("facts");
  facts.replaceChildren();
  const fact = (name, value) => {
    const dt = document.createElement("dt");
    dt.textContent = name;
    const dd = document.createElement("dd");
    dd.textContent = value;
    facts.append(dt, dd);
  };
  const holding = (name) => {
    const id = state.arms?.[name]?.holding;
    return id === "sponge" ? "sponge" : id ? "wipe" : "empty";
  };
  if (fixed) {
    if (!wipeOnly) fact("Sponge", "1 stroke");
    fact("Wet wipe", "3 round trips · 6 passes");
  } else {
    fact("Round", `${state.round} of at most ${state.scene?.limits?.maxRounds ?? 3}`);
    fact("Consent", state.settings?.consent ? "given" : "not yet");
  }
  fact("Pressure", state.settings?.pressure === "gentle" ? "gentle" : "normal");
  fact("Grippers (L/R)", `${holding("left")} / ${holding("right")}`);
  fact("Wipes", `${state.settings?.wipesTaken ?? 0}/${state.settings?.wipesTotal ?? state.scene?.wipes?.count ?? "?"} taken · ${state.settings?.wipesUsed ?? 0} discarded`);
  if (!fixed) fact("Last check", state.verdict ? (state.verdict === "clean" ? "clean" : "soil still visible") : "—");
}

// ---- the step table --------------------------------------------------------------------------------

let stepRows = [];

function resetSteps(steps) {
  stepRows = [];
  $("steps").replaceChildren();
  steps.forEach(addStep);
  if (!steps.length) updateStepTotals();
}

function addStep(step) {
  if (stepRows.some((row) => row.n === step.n)) return;
  stepRows.push(step);
  const tr = document.createElement("tr");
  if (!step.ok && !step.interrupted) tr.className = "bad";
  const cell = (text, cls = "") => {
    const td = document.createElement("td");
    td.className = cls;
    td.textContent = englishDetail(text);
    tr.append(td);
    return td;
  };
  cell(String(step.n), "num");
  cell(step.task === "idle" ? "(listening to the user)" : titles[step.task] ?? step.task);
  cell(`${(step.thinkMs / 1000).toFixed(1)} s`, `num${step.thinkMs > 5000 ? " slow" : ""}`);
  cell(step.execMs ? `${(step.execMs / 1000).toFixed(1)} s` : "—", "num");
  cell(step.tokens ? `${step.tokens.in} (${step.tokens.cached}) / ${step.tokens.out}` : "—", "num");
  const what = cell("", "what");
  if (step.steered) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = step.steered > 1 ? `interrupted while thinking, re-decided ${step.steered} times` : "interrupted while thinking, re-decided once";
    what.append(chip);
  }
  if (step.shorthand) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = "shorthand";
    chip.title = "The planner gave only depth, start and end; the program wrote the RUA job";
    what.append(chip);
  }
  if (step.voice?.length) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = `heard: ${step.voice.map(englishInput).join(" ")}`;
    what.append(chip);
  }
  what.append(document.createTextNode(englishDetail(step.purpose) || (step.action === "wait" ? "wait" : "decision only, no motion")));
  if (step.memo) {
    const memo = document.createElement("small");
    memo.textContent = englishDetail(step.memo);
    what.append(memo);
  }
  if (step.interrupted) what.append(document.createTextNode(" · Paused on request"));
  else if (!step.ok) what.append(document.createTextNode(" ✗ did not succeed"));
  $("steps").append(tr);
  while ($("steps").children.length > 120) $("steps").firstChild.remove();
  tr.scrollIntoView({ block: "nearest" });
  updateStepTotals();
}

function updateStepTotals() {
  const think = stepRows.reduce((sum, step) => sum + step.thinkMs, 0);
  const exec = stepRows.reduce((sum, step) => sum + step.execMs, 0);
  $("steps-total").textContent = stepRows.length ? `${stepRows.length} step${stepRows.length === 1 ? "" : "s"} · thinking ${(think / 1000).toFixed(0)} s · moving ${(exec / 1000).toFixed(0)} s` : "";
  const sorted = stepRows.map((step) => step.thinkMs).sort((x, y) => x - y);
  $("m-brain").textContent = sorted.length ? `${(sorted[Math.floor(sorted.length / 2)] / 1000).toFixed(1)} s` : "—";
}

const bubbles = { user: null, robot: null };

function caption({ who, delta, interim, final, text, src }) {
  const box = $("captions");
  const open = () => {
    const el = document.createElement("div");
    el.className = `bubble ${who} live`;
    const tag = document.createElement("small");
    tag.textContent = who === "user" ? (src === "typed" ? "User · typed" : "User") : "Dignity (robot)";
    const body = document.createElement("span");
    el.append(tag, body);
    box.append(el);
    bubbles[who] = el;
    return el;
  };
  const display = who === "user" ? englishInput : englishReply;
  let el = bubbles[who];
  if (delta) {
    el ??= open();
    el.lastChild.textContent += englishDetail(delta, "");
  } else if (typeof interim === "string") {
    el ??= open();
    el.lastChild.textContent = display(interim);
  }
  if (final) {
    el ??= open();
    el.lastChild.textContent = display(text);
    el.classList.remove("live");
    bubbles[who] = null;
  }
  while (box.children.length > 60) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}

function addLog({ tag, text, at }) {
  if (tag === "step") return; // the step table shows these
  const box = $("log");
  const row = document.createElement("div");
  row.className = tag;
  const time = document.createElement("time");
  time.textContent = new Date(at).toLocaleTimeString("en-GB", { hour12: false });
  const label = document.createElement("span");
  label.className = "tag";
  label.textContent = tag;
  row.append(time, label, document.createTextNode(englishDetail(text)));
  box.append(row);
  while (box.children.length > 300) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}

function renderMetric(metric) {
  if (metric.kind === "reflex") {
    $("m-reflex").textContent = `${metric.ms} ms · "${englishDetail(metric.word, "stop word")}"`;
  } else if (metric.kind === "brain") {
    if (metric.sinceHeardMs !== null) $("m-heard").textContent = `${(metric.sinceHeardMs / 1000).toFixed(1)} s`;
  } else if (metric.kind === "voice") {
    $("m-voice").textContent = `${(metric.ms / 1000).toFixed(1)} s`;
  }
}

function setStatus(text, isError = false) {
  const el = $("voice-status");
  el.textContent = englishDetail(text, "Voice service unavailable. Check the connection.");
  el.classList.toggle("error", isError);
}

// ---- GPT-Live over WebRTC ----------------------------------------------------------------------
// Audio travels on media tracks (the browser's echo cancellation makes speaker playback safe);
// JSON events travel on the data channel and are relayed to the server, which holds the logic.

const live = {
  peer: null,
  channel: null,
  microphone: null,
  ready: false,
  finalized: false,
  seconds: 0,
  closeTimer: null,

  send(event) {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(event));
  },

  async connect() {
    $("live-toggle").disabled = true;
    setStatus("Connecting to GPT-Live…");
    this.finalized = false;
    try {
      const peer = new RTCPeerConnection();
      this.peer = peer;
      peer.addEventListener("track", (event) => {
        const audio = $("audio");
        audio.srcObject = new MediaStream([event.track]);
        audio.play().catch(() => setStatus("The browser blocked autoplay. Click anywhere on the page.", true));
      });
      this.microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      for (const track of this.microphone.getAudioTracks()) peer.addTrack(track, this.microphone);

      // The event channel has to exist before the offer is created.
      const channel = peer.createDataChannel("oai-events");
      this.channel = channel;
      channel.addEventListener("message", ({ data }) => this.onEvent(JSON.parse(data)));
      channel.addEventListener("close", () => {
        if (channel !== this.channel) return;
        this.cleanup(this.finalized ? "" : "the connection was closed");
      });
      peer.addEventListener("connectionstatechange", () => {
        if (peer === this.peer && ["failed", "disconnected"].includes(peer.connectionState) && this.ready) this.cleanup("the network connection dropped");
      });

      await peer.setLocalDescription(await peer.createOffer());
      await new Promise((resolve, reject) => {
        if (peer.iceGatheringState === "complete") return resolve();
        const timer = setTimeout(() => reject(new Error("Timed out while gathering ICE candidates")), 10000);
        peer.addEventListener("icegatheringstatechange", () => {
          if (peer.iceGatheringState === "complete") {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const response = await fetch(backend + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sdp: peer.localDescription.sdp }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
      await peer.setRemoteDescription({ type: "answer", sdp: result.transport.sdp });
      setStatus("Waiting for the session to start…");
      // The HTTP request started the session; session.started arrives on the data channel.
    } catch (error) {
      this.cleanup();
      setStatus(error?.name === "NotAllowedError" ? "Microphone permission was denied. Allow it from the left of the address bar." : String(error?.message ?? error), true);
    }
  },

  onEvent(event) {
    if (event.type === "session.started") {
      this.ready = true;
      $("live-toggle").disabled = false;
      $("live-toggle").textContent = "End voice";
      $("live-toggle").classList.remove("primary");
      $("mic").disabled = false;
      setStatus("Connected. Just talk; you can interrupt it while it is speaking.");
      send({ t: "live_status", connected: true });
      if (local.on) local.stop();
    } else if (event.type === "session.usage.updated") {
      this.seconds = event.usage?.seconds ?? this.seconds;
    } else if (event.type === "session.closed") {
      this.finalized = true;
    }
    send({ t: "live_event", event });
    if (event.type === "session.closed") this.cleanup();
    renderInfo();
  },

  disconnect() {
    if (!this.ready) return this.cleanup();
    $("live-toggle").disabled = true;
    setStatus("Ending the session…");
    this.send({ type: "session.close" });
    this.closeTimer = setTimeout(() => this.cleanup("the session did not confirm that it ended"), 6000);
  },

  cleanup(reason = "") {
    clearTimeout(this.closeTimer);
    const wasReady = this.ready;
    this.microphone?.getTracks().forEach((track) => track.stop());
    const channel = this.channel;
    this.channel = null;
    channel?.close();
    this.peer?.close();
    this.peer = null;
    this.microphone = null;
    this.ready = false;
    this.seconds = 0;
    $("audio").srcObject = null;
    $("live-toggle").disabled = false;
    $("live-toggle").textContent = "Connect voice (GPT-Live, full duplex)";
    $("live-toggle").classList.add("primary");
    $("mic").disabled = true;
    $("mic").textContent = "Mute microphone";
    $("mic").classList.remove("active");
    if (wasReady) send({ t: "live_status", connected: false, reason });
    setStatus(reason ? `Voice ended: ${reason}.` : "", Boolean(reason));
    renderInfo();
  },
};

$("live-toggle").addEventListener("click", () => (live.ready ? live.disconnect() : live.connect()));
$("mic").addEventListener("click", () => {
  const track = live.microphone?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $("mic").textContent = track.enabled ? "Mute microphone" : "Unmute";
  $("mic").classList.toggle("active", !track.enabled);
});

// ---- local voice: a half-duplex stand-in that needs no GPT-Live ----------------------------------

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const local = {
  on: false,
  recognizer: null,
  speaking: false,

  start() {
    if (!Recognition) return setStatus("This browser has no speech recognition. Use Chrome or Edge.", true);
    if (live.ready) return setStatus("GPT-Live is connected, so the browser voice is not needed.");
    this.on = true;
    $("local-toggle").classList.add("active");
    setStatus("Browser voice is on. It listens only while the robot is not speaking (half duplex).");
    this.listen();
    renderInfo();
  },

  listen() {
    if (!this.on || this.speaking || this.recognizer) return;
    const recognizer = new Recognition();
    recognizer.lang = "en-US";
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const text = event.results[i][0].transcript;
        send({ t: "speech", ...(event.results[i].isFinal ? { final: text } : { interim: text }) });
      }
    };
    recognizer.onerror = (event) => {
      if (event.error === "not-allowed") {
        this.stop();
        setStatus("Microphone permission was denied.", true);
      }
    };
    recognizer.onend = () => {
      this.recognizer = null;
      if (this.on && !this.speaking) setTimeout(() => this.listen(), 150);
    };
    this.recognizer = recognizer;
    try {
      recognizer.start();
    } catch {
      this.recognizer = null;
    }
  },

  stop() {
    this.on = false;
    this.recognizer?.abort();
    this.recognizer = null;
    window.speechSynthesis?.cancel();
    $("local-toggle").classList.remove("active");
    renderInfo();
  },
};

function speakLocally(text) {
  if (!voiceOn || live.ready || !local.on || !window.speechSynthesis) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "en-US";
  utterance.rate = 1.02;
  utterance.onstart = () => {
    local.speaking = true;
    local.recognizer?.abort(); // do not transcribe the robot's own voice
  };
  utterance.onend = utterance.onerror = () => {
    local.speaking = window.speechSynthesis.speaking;
    if (!local.speaking) local.listen();
  };
  window.speechSynthesis.speak(utterance);
}

$("local-toggle").addEventListener("click", () => (local.on ? local.stop() : local.start()));

function applyVoiceSwitch() {
  const allowed = info.voice !== false; // the server can rule voice out altogether (VOICE=off)
  const on = voiceOn && allowed;
  $("voice-switch").checked = on;
  $("voice-switch").disabled = !allowed;
  $("voice-switch-label").textContent = on ? "Voice on" : allowed ? "Voice off" : "Voice off (server setting)";
  $("voice-controls").hidden = !on;

  $("text").placeholder = on ? "Type here instead of speaking and press Enter. It goes the same way as voice." : "Voice is off. Type what the robot should do and press Enter.";
  if (!on) {
    if (live.ready) live.disconnect();
    if (local.on) local.stop();
    window.speechSynthesis?.cancel();
    setStatus("");
  }
  renderInfo();
}
$("voice-switch").addEventListener("change", (event) => {
  voiceOn = event.target.checked;
  localStorage.setItem("dignity.voice", voiceOn ? "on" : "off");
  applyVoiceSwitch();
});

// ---- controls ------------------------------------------------------------------------------------

$("stop").addEventListener("click", () => send({ t: "stop" }));
$("connect").addEventListener("click", connectRobot);
// Two clicks, so a slip of the mouse does not drop a raised arm.
let releaseArmed = null;
// Set when RUA refused the ordinary switch-off (the arm could not get back to its rest pose): the button then
// cuts torque where the arm is, and the arm falls unless someone holds it.
let releaseNow = false;
const releaseLabel = () => (releaseNow ? "Cut power now (hold the arm!)" : "Motors off");
$("release").addEventListener("click", async () => {
  const button = $("release");
  if (!releaseArmed) {
    button.textContent = releaseNow ? "Holding the arm? Click again: it drops" : "Click again: arms go limp";
    button.classList.add("danger");
    releaseArmed = setTimeout(() => {
      releaseArmed = null;
      button.textContent = releaseLabel();
      button.classList.remove("danger");
      updateModes();
    }, 4000);
    updateModes();
    return;
  }
  clearTimeout(releaseArmed);
  releaseArmed = null;
  button.classList.remove("danger");
  button.disabled = true;
  updateModes();
  button.textContent = "Switching off…";
  const message = $("conn-msg");
  try {
    const report = await (await fetch(`${backend}/api/robot/release${releaseNow ? "?immediately=1" : ""}`, { method: "POST" })).json();
    message.hidden = false;
    message.classList.toggle("fine", Boolean(report.ok));
    const stillOn = (report.problems ?? []).some((problem) => /still powered/.test(problem));
    message.textContent = report.ok
      ? "Both arms' motors are off."
      : `${englishDetail((report.problems ?? [report.error ?? "Could not switch the motors off"]).join("\n"), "Motor status unknown. Check the controller.")}${stillOn && !releaseNow ? "\nTo switch it off anyway: hold the arm, then use the red button. It cuts the power where the arm is, and the arm drops." : ""}`;
    releaseNow = stillOn;
  } catch (error) {
    message.hidden = false;
    message.classList.remove("fine");
    message.textContent = `The motors-off request failed: ${englishDetail(error.message)}`;
  } finally {
    button.disabled = false;
    button.textContent = releaseLabel();
    button.classList.toggle("danger", releaseNow);
    pollStatus();
  }
});
// Wait for the server's hello so a dropped request cannot look like a successful reset.
$("reset").addEventListener("click", () => send({ t: "reset" }));
$("inject-pick").addEventListener("click", () => send({ t: "inject", skill: "pick" }));
$("say-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("text");
  if (input.value.trim()) send({ t: "text", text: input.value });
  input.value = "";
});
$("phrases").addEventListener("click", (event) => {
  const phrase = event.target.closest("button")?.dataset.say;
  if (phrase) send({ t: "text", text: phrase });
});
document.addEventListener("keydown", (event) => {
  if (!planner.locked() && document.activeElement?.closest("#planner-panel, #pill-brain")) return;
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
  if (event.key === "Escape" || (event.code === "Space" && !typing)) {
    event.preventDefault();
    send({ t: "stop" });
  }
});

connectSocket();
