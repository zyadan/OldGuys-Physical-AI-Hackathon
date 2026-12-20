import { englishDetail } from "./english.js";
// The system at a glance: who talks to whom, with each box coloured by what is true right now
// (green = working, red = not connected, pulsing = busy at this moment, grey = not in use).
const NS = "http://www.w3.org/2000/svg";
const W = 170;
const H = 52;
const COL = [14, 202, 390, 578];
const ROW = [26, 122, 218, 314];

const NODES = [
  { id: "user", col: 0, row: 0, title: "User", sub: "speaks, or types below" },
  { id: "voice", col: 1, row: 0, title: "Voice · GPT-Live", sub: "" },
  { id: "harness", col: 2, row: 0, title: "Harness control loop", sub: "" },
  { id: "astra", col: 3, row: 0, title: "Planner · Astra", sub: "" },
  { id: "reflex", col: 1, row: 1, title: "Stop words", sub: "no model involved" },
  { id: "prompt", col: 3, row: 1, title: "Task prompt file", sub: "" },
  { id: "cams", col: 0, row: 2, title: "Three cameras", sub: "" },
  { id: "preview", col: 1, row: 2, title: "Camera preview service", sub: "" },
  { id: "rua", col: 2, row: 2, title: "RUA server", sub: "" },
  { id: "controller", col: 3, row: 2, title: "Controller (servo bus)", sub: "" },
  { id: "page", col: 1, row: 3, title: "This page", sub: "live video, 3D, status" },
  { id: "left", col: 2, row: 3, title: "Left arm", sub: "" },
  { id: "right", col: 3, row: 3, title: "Right arm", sub: "" },
];

// [from, to, label, both directions]
const EDGES = [
  ["user", "voice", "microphone", true],
  ["voice", "harness", "heard / to say", true],
  ["harness", "astra", "state + 3 images / next step", true],
  ["prompt", "astra", "read at start"],
  ["voice", "reflex", ""],
  ["reflex", "rua", "halt now"],
  ["harness", "rua", "one job per step / state and images", true],
  ["cams", "preview", ""],
  ["preview", "rua", ""],
  ["preview", "page", "video"],
  ["rua", "controller", ""],
  ["controller", "left", ""],
  ["controller", "right", ""],
];

function el(name, attributes = {}, text) {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createFlow(container) {
  const svg = el("svg", { viewBox: `0 0 ${COL[3] + W + 14} ${ROW[3] + H + 14}`, class: "flow-svg", role: "img", "aria-label": "System diagram" });
  const defs = el("defs");
  const marker = el("marker", { id: "flow-arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" });
  marker.append(el("path", { d: "M0,0 L10,5 L0,10 z", class: "flow-head" }));
  defs.append(marker);
  svg.append(defs);

  const labels = [];
  const byId = Object.fromEntries(NODES.map((node) => [node.id, { ...node, x: COL[node.col], y: ROW[node.row] }]));
  for (const [from, to, label, both] of EDGES) {
    const a = byId[from];
    const b = byId[to];
    let x1, y1, x2, y2;
    if (a.row === b.row) {
      const forward = b.x > a.x;
      [x1, y1, x2, y2] = [forward ? a.x + W : a.x, a.y + H / 2, forward ? b.x : b.x + W, b.y + H / 2];
    } else {
      const down = b.y > a.y;
      // A slanted line leaves from the quarter of the box nearer the other one, so it does not hide a straight one.
      const shift = a.col === b.col ? 0 : Math.sign(b.col - a.col) * (W / 4);
      [x1, y1, x2, y2] = [a.x + W / 2 + shift, down ? a.y + H : a.y, b.x + W / 2 - shift, down ? b.y : b.y + H];
    }
    const line = el("line", { x1, y1, x2, y2, class: "flow-edge", "marker-end": "url(#flow-arrow)" });
    if (both) line.setAttribute("marker-start", "url(#flow-arrow)");
    svg.append(line);
    // The gap between two boxes in a row is narrower than the words, so those labels sit above the boxes' top edge.
    if (label) labels.push(el("text", { x: (x1 + x2) / 2, y: a.row === b.row ? a.y - 7 : (y1 + y2) / 2 - 5, class: "flow-label", "text-anchor": "middle" }, label));
  }

  const parts = {};
  for (const node of Object.values(byId)) {
    const group = el("g", { class: "flow-node", transform: `translate(${node.x},${node.y})` });
    const title = el("text", { x: W / 2, y: 21, class: "flow-title", "text-anchor": "middle" }, node.title);
    const sub = el("text", { x: W / 2, y: 39, class: "flow-sub", "text-anchor": "middle" }, node.sub);
    const hint = el("title");
    group.append(el("rect", { width: W, height: H, rx: 9 }), title, sub, hint);
    svg.append(group);
    parts[node.id] = { group, title, sub, hint };
  }
  svg.append(...labels);
  container.replaceChildren(svg);

  // A box holds about 28 Latin letters of small text; a Chinese character takes two.
  const short = (text, max = 28) => {
    let used = 0;
    let out = "";
    for (const char of text) {
      used += char.charCodeAt(0) > 255 ? 2 : 1;
      if (used > max) return `${out}…`;
      out += char;
    }
    return out;
  };
  /** state: "ok" | "bad" | "warn" | "busy" | "" (not in use) */
  function set(id, state, sub, title) {
    const part = parts[id];
    part.group.setAttribute("class", `flow-node ${state}`);
    if (sub !== undefined) {
      sub = englishDetail(sub);
      part.sub.textContent = short(sub);
      part.hint.textContent = sub;
    }
    if (title !== undefined) part.title.textContent = englishDetail(title);
  }

  const MODE = { holding: "powered", moving: "moving", disabled: "motors off", faulted: "fault", disconnected: "not connected", reconnected: "motors off" };
  return {
    /**
     * @param info    the server's hello info
     * @param status  /api/robot/status
     * @param state   the harness state
     * @param voice   {live, local, elsewhere}
     * @param cams    which camera pictures are arriving, by slot
     */
    update({ info = {}, status = {}, state = {}, voice = {}, cams = {} }) {
      const sim = Boolean(status.simulated) || info.robot !== "rua";
      const running = state.phase && state.phase !== "idle" && state.phase !== "done";
      set("user", voice.off ? "ok" : voice.live || voice.local ? "ok" : "", voice.off ? "types below (voice is off)" : voice.live || voice.local ? "being listened to" : "speaks, or types below");
      set("voice", voice.off ? "" : voice.live ? "ok" : voice.local ? "warn" : info.hasKey ? "" : "bad", voice.off ? "switched off" : voice.live ? `${info.liveModel ?? ""} connected` : voice.local ? "browser voice (stand-in)" : info.hasKey ? "not connected" : "no API key");
      const current = state.tasks?.[state.cursor];
      const PHASE = { idle: "idle", running: "running", waiting_consent: "waiting for consent", paused: "paused", done: "done" };
      set("harness", state.phase === "paused" ? "warn" : running ? "busy" : "ok", running && current ? `${state.cursor + 1}. ${current.titleEn ?? current.title}` : PHASE[state.phase] ?? "idle");
      const rules = /scripted|rules/i.test(info.brain ?? "");
      set("astra", state.thinking || state.answering ? "busy" : rules ? "warn" : "ok", state.thinking ? "deciding the next step…" : state.answering ? "answering the user…" : rules ? "rule-based stand-in (no key)" : `${info.brain ?? ""} · ${info.effort ?? ""}`);
      set("reflex", state.phase === "paused" && state.pausedBy === "reflex" ? "warn" : "ok", state.phase === "paused" && state.pausedBy === "reflex" ? "just fired: halted" : "no model involved");
      set("prompt", info.prompt ? "ok" : "", info.prompt ? info.prompt.split("/").pop() : "not set: built-in brief");

      if (sim) {
        set("cams", "", "drawn from the simulation");
        set("preview", "", "not used in simulation");
        set("rua", state.executing ? "busy" : "ok", state.executing ? `running: ${state.executing}` : "simulated (RUA job format)", "RUA stand-in");
        set("controller", "", "not used in simulation");
        for (const side of ["left", "right"]) set(side, state.arms?.[side]?.moving ? "busy" : "ok", state.arms?.[side]?.moving ? "moving" : "simulated");
        return;
      }
      const cameras = status.cameras ?? [];
      const seen = cameras.filter((camera) => cams[camera.slot]).length;
      const inRua = cameras.filter((camera) => camera.available).length;
      set("cams", seen === 3 ? "ok" : seen ? "warn" : "bad", `${seen}/3 streaming`);
      set("preview", seen ? "ok" : "bad", seen ? "streaming" : "no picture");
      set("rua", !status.server ? "bad" : state.executing ? "busy" : status.readiness === "ready" ? "ok" : "warn", !status.server ? "not answering" : state.executing ? `running: ${state.executing}` : `${status.readiness ?? "?"} · cameras ${inRua}/3`, "RUA server");
      const up = status.controller === "online" || status.controller === "unmanaged";
      set("controller", !status.server ? "" : up ? "ok" : "bad", !status.server ? "unknown" : up ? "connected" : "not connected");
      for (const side of ["left", "right"]) {
        const arm = (status.arms ?? []).find((item) => item.side === side);
        const label = `${side === "left" ? "Left arm" : "Right arm"}${arm?.name ? ` ${arm.name}` : ""}`;
        if (!arm) set(side, "bad", "not in RUA", label);
        else if (!up) set(side, "warn", "waiting for controller", label);
        else set(side, arm.mode === "moving" ? "busy" : arm.mode === "holding" ? "ok" : arm.mode === "faulted" ? "bad" : "warn", MODE[arm.mode] ?? arm.mode, label);
      }
    },
  };
}
