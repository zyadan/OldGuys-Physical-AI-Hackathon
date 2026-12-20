// Entry point: static files, the GPT-Live session endpoint, and one WebSocket for the browser.
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import { ROOT, loadConfig } from "./config.js";
import { PLANNERS, makePlanners } from "./harness/planner.js";
import { Harness } from "./harness/harness.js";
import { RuaBackend } from "./harness/rua_backend.js";
import { armsState, prepareRobot, releaseArms, reviveCameras, robotStatus } from "./harness/rua_setup.js";
import { ScriptedPlanner } from "./harness/scripted.js";
import { StandInRobot } from "./harness/standin.js";
import { World, loadScene } from "./harness/world.js";
import { createLiveSession } from "./live.js";
import { Orchestrator } from "./orchestrator.js";
import { astraInstructions } from "./prompts.js";

// three.js for the page's 3D view, served from the local npm installation.
const THREE_FILES = {
  "three.module.js": "build/three.module.js",
  "three.core.js": "build/three.core.js",
  "OrbitControls.js": "examples/jsm/controls/OrbitControls.js",
  "STLLoader.js": "examples/jsm/loaders/STLLoader.js",
};

/** Closed and open jaw angle from an RUA arm profile ([gripper] closed_position_radians / open_position_radians). */
function gripperRange(profilePath) {
  try {
    const text = readFileSync(profilePath, "utf8");
    const closed = Number(/^closed_position_radians\s*=\s*(-?[\d.eE+-]+)/m.exec(text)?.[1]);
    const open = Number(/^open_position_radians\s*=\s*(-?[\d.eE+-]+)/m.exec(text)?.[1]);
    if (Number.isFinite(closed) && Number.isFinite(open)) return { closed, open };
  } catch {
    /* fall through to a typical SO-101 jaw */
  }
  return { closed: -0.17, open: 1.75 };
}

const MIME = {
  ".urdf": "application/xml; charset=utf-8",
  ".stl": "model/stl",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// Optional skill-queue modules load only when CONTROL=plan is selected.
async function buildPlanStack(cfg, openai, deps) {
  let parts;
  try {
    parts = await Promise.all(["./brain.js", "./brain_fake.js", "./executor.js", "./robot/http.js", "./robot/mock.js", "./robot/rua.js"].map((file) => import(file)));
  } catch (error) {
    throw new Error(`CONTROL=plan requires optional skill-queue modules. Use CONTROL=harness for the care console: ${error?.message ?? error}`);
  }
  const [{ AstraBrain }, { FakeBrain }, { Executor }, { HttpRobot }, { MockRobot }, { RuaRobot }] = parts;
  const robot =
    deps.robot ??
    (cfg.robot === "rua"
      ? new RuaRobot({
          url: cfg.ruaUrl,
          robot: cfg.ruaRobot,
          token: cfg.ruaToken,
          mainArm: cfg.ruaMainArm,
          helperArm: cfg.ruaHelperArm,
          cameras: cfg.ruaCameras,
          posesFile: cfg.ruaPoses,
          referenceFile: cfg.ruaReference,
          autoEnable: cfg.ruaAutoEnable,
          record: cfg.ruaRecord,
        })
      : cfg.robot === "http"
        ? new HttpRobot({ url: cfg.robotUrl })
        : new MockRobot({ speed: cfg.mockSpeed }));
  const exec = new Executor(robot);
  const brain =
    cfg.brain === "astra" && openai
      ? new AstraBrain({ client: openai, exec, model: cfg.astraModel, effort: cfg.astraEffort, timeoutMs: cfg.astraTimeoutMs, images: cfg.astraImages, serviceTier: cfg.astraServiceTier, instructions: astraInstructions(cfg.voiceLang) })
      : new FakeBrain({ exec });
  return { robot, exec, brain };
}

/** The harness: a loop of small subtasks, one planner call and one RUA job per pass. */
async function buildHarness(cfg, openai, deps) {
  const source = deps.scene ?? loadScene(cfg.scenePath);
  const v4 = source.flow === "fixed" && (!cfg.promptFile || /^viewer_prompt_v4_(side|prone)_en\.txt$/.test(path.basename(cfg.promptFile)));
  // Keep the demo supplies and task brief local to the simulator, including after reset.
  const scene = v4 && cfg.robot === "mock" ? { ...source, wipeOnly: true } : source;
  const world = new World(scene);
  const robot =
    deps.robot ??
    (cfg.robot === "rua"
      ? new RuaBackend({ url: cfg.ruaUrl, robot: cfg.ruaRobot, token: cfg.ruaToken, cameras: cfg.ruaCameras, arms: cfg.ruaArms, scene, world })
      : new StandInRobot({ scene, world, speed: cfg.mockSpeed }));
  await robot.loadSpecs?.();
  const real = cfg.brain === "astra" && openai;
  // PROMPT_FILE: the task brief comes from a file. A missing or empty file stops the start, so a typo in the
  // path cannot silently fall back to the built-in text.
  let brief = null;
  if (scene.wipeOnly) {
    cfg.promptFile = path.join(ROOT, "../2_RUA_Prompt/viewer_prompt_v4_wipe_only_en.txt");
  } else if (v4) {
    const pose = scene.model.pose === "prone" ? "prone" : "side";
    const directory = cfg.promptFile ? path.dirname(cfg.promptFile) : path.join(ROOT, "../2_RUA_Prompt");
    cfg.promptFile = path.join(directory, `viewer_prompt_v4_${pose}_en.txt`);
  }
  if (cfg.promptFile) {
    const text = readFileSync(cfg.promptFile, "utf8");
    if (!text.trim()) throw new Error(`PROMPT_FILE is empty: ${cfg.promptFile}`);
    brief = { text, source: path.relative(path.join(ROOT, ".."), cfg.promptFile), arms: cfg.ruaArms, cameras: cfg.ruaCameras };
  }
  cfg.brief = brief;
  cfg.wipeOnly = !!scene.wipeOnly;
  const { model, side } = deps.planner
    ? { model: deps.planner, side: deps.sidePlanner ?? deps.planner }
    : makePlanners({ cfg, scene, robot, client: openai, session: deps.session }, real ? cfg.astraModel : null, cfg.astraEffort);
  const harness = new Harness({ scene, world, robot, model, side, quickEffort: (real && cfg.astraQuickEffort) || null, images: cfg.astraImages, maxSpeed: cfg.maxSpeedDps });
  // What the voice layer calls "the brain" is here only a door into the loop: the words join whatever
  // decision is being made, and the line to speak comes back from that decision.
  const brain = {
    get name() { return harness.model.name; },
    reset() {},
    async turn(context) {
      const startedAt = performance.now();
      const spoken = context.inputs.filter((item) => item.kind === "user");
      const lines = await Promise.all(spoken.map((item) => harness.userSaid({ text: item.text, reflex: item.reflex, src: item.src })));
      return { say: lines.find(Boolean) ?? "", tools: [], note: "handled inside the control loop's decision", modelMs: Math.round(performance.now() - startedAt) };
    },
  };
  cfg.cues = {
    consent: {
      en: scene.wipeOnly ? "The wet wipe is ready. May I begin?" : "The sponge is ready and I am holding it in front, not touching yet. May I begin?",
    },
  };
  return { robot, exec: harness, brain, harness };
}

/** Build the whole app. Tests pass their own config and OpenAI client. */
export async function createApp(overrides = {}, deps = {}) {
  const cfg = loadConfig(overrides);
  // A socket belongs to one backend for its entire lifetime. Never retarget an
  // in-flight voice turn, queued job or another tab when the operator changes views.
  const dual = cfg.control === "harness" && cfg.robot === "rua";
  let openai = deps.openai ?? null;
  if (!openai && cfg.apiKey) {
    const { default: OpenAI } = await import("openai");
    openai = new OpenAI({ apiKey: cfg.apiKey });
  }

  const primary = await createRuntime(cfg, { ...deps, openai }, dual);
  const sim = dual
    ? await createRuntime({ ...cfg, robot: "mock", brain: "fake", apiKey: "", ruaAutoEnable: false, consoleLog: false }, { openai, session: deps.session }, true)
    : primary.robot.kind === "standin" ? primary : null;
  const server = http.createServer((req, res) => {
    const url = URL.parse(req.url, "http://localhost");
    if (!url) return res.writeHead(400).end();
    if (url.pathname.startsWith("/sim/api/")) {
      if (!sim) return res.writeHead(404).end();
      url.pathname = url.pathname.slice(4);
      return sim.handleRequest(req, res, url);
    }
    return primary.handleRequest(req, res, url);
  });
  server.on("upgrade", (req, socket, head) => {
    const path = req.url.split("?")[0];
    const target = path === "/sim/ws" ? sim : path === "/ws" ? primary : null;
    if (!target) return socket.destroy();
    target.wss.handleUpgrade(req, socket, head, (ws) => target.wss.emit("connection", ws, req));
  });
  return {
    ...primary,
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(cfg.port, cfg.host, () => resolve(server.address()));
    }),
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      await Promise.all([primary.close(), dual && sim.close(), closed]);
    },
  };
}

async function createRuntime(cfg, deps, canSwitch) {
  // Share the server-side client only. Voice ownership, planner and robot are per runtime.
  const openai = deps.openai ?? null;
  const plannerClient = deps.plannerClient ?? openai;

  let robot;
  let exec;
  let brain;
  let harness = null;
  if (cfg.control === "harness") {
    ({ robot, exec, brain, harness } = await buildHarness(cfg, openai, deps));
  } else {
    ({ robot, exec, brain } = await buildPlanStack(cfg, openai, deps));
  }

  if (cfg.realPlannerOnArms && robot.kind === "rua" && /\(rules\)/.test(brain.name)) {
    throw new Error("ROBOT=rua needs the real planner: put OPENAI_API_KEY in 1_Voice_Interface/.env (and leave BRAIN unset). Without a key the rule-based stand-in would drive the real arms from estimated positions. For a dry run use ROBOT=mock (./voice.sh start --sim).");
  }

  // The hub connects the orchestrator to whatever browsers are open.
  const clients = new Set();
  const history = [];
  let liveOwner = null;
  const hub = {
    get liveConnected() {
      return Boolean(liveOwner && liveOwner.readyState === 1);
    },
    ui(message) {
      if (message.t === "log" || message.t === "metric" || (message.t === "caption" && message.final)) {
        history.push(message);
        if (history.length > 200) history.shift();
      }
      // Running in the background there may be no page open, so the event log also goes to the process log.
      if (cfg.consoleLog && message.t === "log") console.log(`${new Date(message.at ?? Date.now()).toTimeString().slice(0, 8)} [${message.tag}] ${message.text}`);
      const data = JSON.stringify(message);
      for (const client of clients) if (client.readyState === 1) client.send(data);
    },
    liveSend(event) {
      if (!this.liveConnected) return false;
      liveOwner.send(JSON.stringify({ t: "live_send", event }));
      return true;
    },
  };
  const orch = new Orchestrator({ cfg, exec, robot, brain, hub });
  // A real robot connects in the background, so a missing server shows in the event log straight away.
  if (harness) {
    harness.on("log", ({ tag, text, en }) => orch.log(tag, text, en));
    harness.on("say", (text) => orch.say(text));
    harness.on("step", (step) => hub.ui({ t: "step", step }));
    let armsQueued = null;
    harness.on("arms", (payload) => {
      const pending = armsQueued !== null;
      armsQueued = payload;
      if (pending) return;
      setTimeout(() => {
        hub.ui({ t: "arms", ...armsQueued });
        armsQueued = null;
      }, 50);
    });
    robot.on("frames", (frames) => hub.ui({ t: "frames", frames }));
    harness.model.warm?.();
    harness.side.warm?.();
  }
  if (harness?.scene.wipeOnly) orch.log("app", "Wet wipe only · V4 simulation ready.");
  else if (cfg.brief) orch.log("app", `Task prompt read from ${cfg.brief.source} (${cfg.brief.text.length} characters)${harness && /\(rules\)/.test(brain.name) ? "; the rule-based planner is in use and does not read it" : ""}`);
  // A real robot is prepared and connected in the background, so a missing server shows in the event log.
  const onRua = Boolean(harness && cfg.robot === "rua" && !deps.robot);
  let preparing = null;
  /** Controller online, cameras live, motors on, then join the RUA session. Also behind the page's Connect button. */
  const prepare = (auto) =>
    (preparing ??= (async () => {
      let report = { ok: true, problems: [] };
      if (auto) {
        report = await prepareRobot(cfg, (text) => orch.log("robot", text), deps.prepare ?? {}).catch((error) => ({ ok: false, problems: [error?.message ?? String(error)] }));
        for (const problem of report.problems) orch.log("error", `Preparing the arms: ${problem}`);
      }
      const result = await robot.start?.();
      if (result) orch.log(result.ok ? "robot" : "error", result.ok ? `RUA connected: ${result.detail}` : `RUA connection failed: ${result.detail}`);
      if (result && !result.ok) report = { ok: false, problems: [...report.problems, `RUA connection failed: ${result.detail}`] };
      return report;
    })().finally(() => {
      preparing = null;
    }));
  const ready = prepare(onRua && cfg.ruaAutoEnable);
  // Keep the cameras alive for as long as the app runs.
  let cameraWatch = null;
  if (onRua && cfg.ruaAutoEnable) {
    let busy = false;
    let lastProblem = "";
    cameraWatch = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await ready;
        const problem = (await reviveCameras(cfg, (text) => orch.log("robot", text))).join(". ");
        if (problem && problem !== lastProblem) orch.log("error", problem);
        lastProblem = problem;
      } catch {
        /* the next round tries again */
      } finally {
        busy = false;
      }
    }, 20000);
    cameraWatch.unref();
  }

  const info = () => ({
    hasKey: Boolean(openai),
    liveModel: cfg.liveModel,
    brain: brain.name,
    robot: robot.kind,
    trigger: cfg.brainTrigger,
    images: cfg.astraImages,
    lang: cfg.voiceLang,
    voice: cfg.voice,
    live: hub.liveConnected,
    control: cfg.control,
    effort: cfg.astraEffort,
    planner: harness && !deps.planner ? {
      models: PLANNERS, model: cfg.astraModel, available: Boolean(plannerClient),
      local: harness.model instanceof ScriptedPlanner, allowLocal: robot.kind === "standin",
    } : null,
    prompt: cfg.brief ? cfg.brief.source : "",
    liveCameras: onRua && Boolean(cfg.ruaPreviewUrl),
    canSwitch,
    flow: harness?.scene.flow ?? null,
  });

  function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  async function readJson(req, limit = 262144) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error("request body too large"), { status: 413 });
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  }

  const grippers = { left: gripperRange(cfg.viewProfile.left), right: gripperRange(cfg.viewProfile.right) };
  const webRoot = path.join(ROOT, cfg.control === "harness" ? "web" : "web_plan");
  async function handleRequest(req, res, url) {
    try {
      if (req.method === "GET" && url.pathname === "/api/config") return sendJson(res, 200, info());

      if (req.method === "POST" && url.pathname === "/api/planner") {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return sendJson(res, 403, { error: "Unexpected origin." });
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") return sendJson(res, 415, { error: "Expected JSON." });
        const choice = await readJson(req, 2048);
        const settings = info().planner;
        if (!settings) return sendJson(res, 403, { error: "Planner settings are unavailable." });
        const local = choice?.local === true;
        const { model, effort } = choice ?? {};
        if (local) {
          if (!settings.allowLocal) return sendJson(res, 403, { error: "Real arms require an OpenAI planner." });
        } else {
          if (typeof model !== "string" || !Object.hasOwn(PLANNERS, model) || !PLANNERS[model].includes(effort))
            return sendJson(res, 400, { error: "Choose a supported OpenAI model and reasoning effort." });
          if (!plannerClient) return sendJson(res, 503, { error: "No OpenAI key is configured on this server." });
        }
        // No await between the idle check and the swap. Never retarget a pending
        // motion, a paused task, or the continuation of another model's call.
        const state = harness.uiState();
        if (preparing || hub.liveConnected || orch.busy || harness.missionActive() || harness.inbox.length ||
            state.executing || state.thinking || state.answering || Object.values(state.arms).some((arm) => arm.moving)) {
          return sendJson(res, 409, { error: "Finish or reset the task and end voice before changing the planner." });
        }
        const next = makePlanners({ cfg, scene: harness.scene, robot, client: plannerClient, session: deps.session }, local ? null : model, effort);
        harness.model.close();
        harness.side.close();
        harness.model = next.model;
        harness.side = next.side;
        harness.thread = null;
        harness.quickEffort = null;
        cfg.brain = local ? "fake" : "astra";
        if (!local) {
          cfg.astraModel = model;
          cfg.astraEffort = effort;
        }
        const updated = info();
        orch.log("app", local ? "Simulation restored to local rules." : "OpenAI planner set to " + model + " with " + effort + " reasoning effort.");
        hub.ui({ t: "info", info: updated });
        return sendJson(res, 200, updated);
      }

      // ---- live 3D view of the two arms ----
      const three = req.method === "GET" && /^\/three\/([\w.]+)$/.exec(url.pathname);
      if (three && THREE_FILES[three[1]]) {
        const file = path.join(cfg.viewThree, THREE_FILES[three[1]]);
        if (!existsSync(file)) return sendJson(res, 404, { error: "three.js is not installed where VIEW_THREE_DIR points" });
        res.writeHead(200, { "Content-Type": MIME[".js"], "Cache-Control": "max-age=3600" });
        return createReadStream(file).pipe(res);
      }
      if (req.method === "GET" && url.pathname === "/api/arms/model") {
        const have = (side) => existsSync(cfg.viewUrdf[side]);
        return sendJson(res, 200, {
          live: onRua,
          three: existsSync(path.join(cfg.viewThree, THREE_FILES["three.module.js"])),
          arms: Object.fromEntries(["left", "right"].map((side) => [side, { name: onRua ? cfg.ruaArms[side] : side, urdf: have(side) ? `/api/arms/${side}/model/${path.basename(cfg.viewUrdf[side])}` : null, gripper: grippers[side], base: harness?.scene?.bases?.[side] ?? null }])),
          scene: harness?.scene ?? null,
        });
      }
      const armFile = req.method === "GET" && /^\/api\/arms\/(left|right)\/model\/(.+)$/.exec(url.pathname);
      if (armFile) {
        // The URDF itself and the meshes it names, all from the URDF's own folder and nowhere else.
        const root = path.dirname(cfg.viewUrdf[armFile[1]]);
        const file = path.resolve(root, decodeURIComponent(armFile[2]));
        if (!file.startsWith(root + path.sep) || ![".urdf", ".stl"].includes(path.extname(file).toLowerCase()) || !existsSync(file) || !statSync(file).isFile()) return sendJson(res, 404, { error: "not found" });
        res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()], "Cache-Control": "max-age=3600" });
        return createReadStream(file).pipe(res);
      }
      if (req.method === "GET" && url.pathname === "/api/arms/state") {
        if (!onRua) return sendJson(res, 200, { live: false });
        try {
          return sendJson(res, 200, { live: true, arms: await armsState(cfg, grippers, deps.prepare ?? {}) });
        } catch (error) {
          return sendJson(res, 200, { live: true, arms: {}, error: error?.message ?? String(error) });
        }
      }

      // ---- our own console: connection status, one-click connect, live cameras ----
      if (req.method === "GET" && url.pathname === "/api/robot/status") {
        if (!onRua) return sendJson(res, 200, { kind: robot.kind, simulated: true });
        return sendJson(res, 200, { kind: "rua", url: cfg.ruaUrl, auto: cfg.ruaAutoEnable, busy: Boolean(preparing), ...(await robotStatus(cfg, deps.prepare ?? {})) });
      }
      if (req.method === "POST" && url.pathname === "/api/robot/prepare") {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return sendJson(res, 403, { error: "unexpected origin" });
        if (!onRua) return sendJson(res, 200, { ok: true, problems: [], simulated: true });
        orch.log("robot", "The page asked to connect and prepare the arms");
        return sendJson(res, 200, await prepare(true));
      }
      if (req.method === "POST" && url.pathname === "/api/robot/release") {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return sendJson(res, 403, { error: "unexpected origin" });
        if (!onRua) return sendJson(res, 200, { ok: true, problems: [], simulated: true });
        const immediately = url.searchParams.get("immediately") === "1";
        orch.log("robot", immediately ? "The page asked to cut both arms' power where they are" : "The page asked to switch both arms' motors off");
        // Whatever is running stops first, then the motors go off.
        await Promise.resolve(orch.reflexStop("STOP", "button")).catch(() => {});
        const report = await releaseArms(cfg, (text) => orch.log("robot", text), { ...(deps.prepare ?? {}), immediately });
        for (const problem of report.problems) orch.log("error", problem);
        return sendJson(res, 200, report);
      }
      const camera = req.method === "GET" && /^\/api\/camera\/(left|mid|right)$/.exec(url.pathname);
      if (camera) {
        const slot = camera[1];
        const name = cfg.ruaCameras?.[slot];
        let jpeg = null;
        if (onRua && name && cfg.ruaPreviewUrl) {
          const upstream = await fetch(`${cfg.ruaPreviewUrl}/preview/${name}`, { signal: AbortSignal.timeout(2500) }).catch(() => null);
          if (upstream?.ok) jpeg = Buffer.from(await upstream.arrayBuffer());
        } else {
          const last = robot.frames?.()?.[slot];
          if (last) jpeg = Buffer.from(last, "base64");
        }
        if (!jpeg) return sendJson(res, 503, { error: "no picture" });
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": jpeg.length });
        return res.end(jpeg);
      }

      if (req.method === "POST" && url.pathname === "/api/session") {
        // Only this app's own page may start a voice session.
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return sendJson(res, 403, { error: "unexpected origin" });
        if (!cfg.voice) return sendJson(res, 403, { error: "Voice is switched off on the server (VOICE=off)." });
        if (!openai) return sendJson(res, 503, { error: "OPENAI_API_KEY is not set on the server. Put it in .env and restart." });
        const body = await readJson(req);
        if (typeof body.sdp !== "string" || !body.sdp.trim()) return sendJson(res, 400, { error: "an SDP offer is required" });
        try {
          return sendJson(res, 201, await createLiveSession(openai, cfg, body.sdp));
        } catch (error) {
          const detail = error?.error?.message ?? error?.message ?? String(error);
          orch.log("error", `Could not create the GPT-Live session: ${error?.status ?? ""} ${detail}`);
          return sendJson(res, error?.status ?? 502, { error: `GPT-Live session creation failed: ${detail}` });
        }
      }

      if (req.method === "GET") {
        const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
        const file = path.resolve(webRoot, relative);
        if (file.startsWith(webRoot + path.sep) && existsSync(file) && statSync(file).isFile()) {
          res.writeHead(200, { "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store" });
          return createReadStream(file).pipe(res);
        }
      }
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
    }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  wss.on("connection", (socket) => {
    clients.add(socket);
    socket.send(JSON.stringify({ t: "hello", info: info(), state: exec.uiState(), history, frames: harness ? robot.frames() : undefined }));

    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      switch (message.t) {
        case "switch_mode": {
          if (!canSwitch) break;
          const state = exec.uiState();
          const blocked = preparing || hub.liveConnected || orch.busy || exec.isActive() || state.executing || state.thinking || state.answering ||
            Object.values(state.arms ?? {}).some((arm) => arm.moving);
          socket.send(JSON.stringify(blocked
            ? { t: "mode_blocked" }
            : { t: "mode_ready", mode: robot.kind === "standin" ? "real" : "sim" }));
          break;
        }
        case "live_event":
          if (socket === liveOwner) orch.onLiveEvent(message.event);
          break;
        case "live_status":
          if (message.connected) {
            liveOwner = socket;
          } else if (socket === liveOwner) {
            liveOwner = null;
          }
          orch.log("live", message.connected ? "Voice connected (GPT-Live, WebRTC)" : `Voice disconnected${message.reason ? `: ${message.reason}` : ""}`);
          hub.ui({ t: "info", info: info() });
          break;
        case "text":
          orch.onTyped(message.text);
          break;
        case "speech":
          orch.onLocalSpeech(message);
          break;
        case "stop":
          orch.reflexStop("STOP", "button");
          break;
        case "reset":
          history.length = 0;
          orch.reset().then(() => hub.ui({ t: "hello", info: info(), state: exec.uiState() }));
          break;
        case "inject":
          robot.inject(String(message.skill));
          orch.log("app", `Set: the next grasp will miss (to test recovery)`);
          break;
        case "frames":
          if (message.frames && typeof message.frames === "object") robot.setFrames(message.frames);
          break;
        default:
          break;
      }
    });
    socket.on("close", () => {
      clients.delete(socket);
      if (socket === liveOwner) {
        liveOwner = null;
        hub.ui({ t: "info", info: info() });
      }
    });
  });

  return {
    cfg,
    handleRequest,
    wss,
    hub,
    orch,
    exec,
    robot,
    brain,
    harness,
    ready,
    close: () =>
      new Promise((resolve) => {
        if (cameraWatch) clearInterval(cameraWatch);
        harness?.model.close?.();
        harness?.side.close?.();
        for (const client of clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // The rule-based stand-in planner sends fixed positions from the scene file. That is fine in simulation and
  // not something to let loose on real arms by accident, so started from the command line it is refused.
  const app = await createApp({ consoleLog: true, realPlannerOnArms: process.env.ALLOW_RULES_ON_ARMS !== "1" }).catch((error) => {
    console.error(`Could not start: ${error?.message ?? error}`);
    process.exit(1);
  });
  try {
    const address = await app.listen();
    const shown = app.cfg.host === "0.0.0.0" ? "localhost" : app.cfg.host;
    console.log(`\nDignity voice interface  ->  http://${shown === "127.0.0.1" ? "localhost" : shown}:${address.port}\n`);
    console.log(`  voice    ${!app.cfg.voice ? "off (VOICE=off): requests are typed on the page" : app.cfg.apiKey ? `GPT-Live (${app.cfg.liveModel}), full duplex over WebRTC` : "no OPENAI_API_KEY: GPT-Live is off; use typed text or the browser's local voice"}`);
    console.log(`  control  ${app.harness ? "harness: one planner call and one RUA job per step; new words re-plan a step that has not run yet" : "plan: skill queue"}`);
    console.log(`  planner  ${app.brain.name}${/\(rules\)/.test(app.brain.name) ? "  (rule-based stand-in)" : `  (effort ${app.cfg.astraEffort}, images ${app.cfg.astraImages})`}`);
    console.log(`  prompt   ${app.cfg.brief ? `task brief from ${app.cfg.brief.source}` : "built-in (server/harness/prompts.js)"}`);
    console.log(`  robot    ${app.robot.kind}${app.robot.kind === "http" ? ` at ${app.cfg.robotUrl}` : app.robot.kind === "rua" ? ` at ${app.cfg.ruaUrl} (real arms through Hebbian RUA)` : app.robot.kind === "standin" ? " (stand-in executor with RUA's real job schema; no RUA server on this computer)" : " (simulated dual arm)"}\n`);
  } catch (error) {
    console.error(error.code === "EADDRINUSE" ? `Port ${app.cfg.port} is in use. Set PORT in .env to another value.` : error);
    process.exit(1);
  }
}
