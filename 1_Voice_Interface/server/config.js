// Runtime configuration. Values come from the environment, or from a .env file next to package.json.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// .env next to package.json wins; the shared one in the project root (one level up) fills in the rest.
// Variables already set in the real environment are never overwritten.
for (const envFile of [path.join(ROOT, ".env"), path.join(ROOT, "..", ".env")]) {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

const env = process.env;
const num = (value, fallback) => (Number.isFinite(Number(value)) && value !== undefined && value !== "" ? Number(value) : fallback);
const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

export function loadConfig(overrides = {}) {
  // Support both environment variable names.
  const apiKey = (env.OPENAI_API_KEY || env.OPENAI_SECRET_KEY || "").trim();
  // How the arms are driven.
  //   harness - a loop of small subtasks; each planner call returns one RUA job (the current design)
  //   plan    - the planner queues named skills and an executor runs them
  const control = oneOf(overrides.control ?? env.CONTROL, ["harness", "plan"], "harness");
  const cfg = {
    control,
    scenePath: path.resolve(ROOT, env.SCENE || "config/scene.json"),
    // A text file with the task, the table layout and the rules, written in plain English. When set, the planner
    // reads the task from this file instead of the built-in text (server/harness/prompts.js). Read at start-up.
    promptFile: env.PROMPT_FILE ? path.resolve(ROOT, env.PROMPT_FILE) : "",
    host: env.HOST || "127.0.0.1",
    port: num(env.PORT, 8787),
    apiKey,

    // Only the legacy plan page has a language setting.
    voiceLang: control === "harness" ? "en" : oneOf(env.VOICE_LANG, ["zh", "en"], "zh"),
    // VOICE=off: no microphone and no spoken replies at all; requests are typed on the page. The control loop,
    // the planner and the arms work exactly the same. The page also has its own switch when this is on.
    voice: oneOf(env.VOICE, ["on", "off"], "on") === "on",

    // Voice front end: GPT-Live over WebRTC from the browser.
    liveModel: env.LIVE_MODEL || "gpt-live-1.1",
    liveVoice: env.LIVE_VOICE || "", // empty keeps the API default (marin)
    liveSpeechEagerness: oneOf(env.LIVE_SPEECH_EAGERNESS, ["low", "medium", "high"], ""),
    liveAckDelayMs: env.LIVE_ACK_DELAY_MS ? num(env.LIVE_ACK_DELAY_MS, 0) : null,
    liveGreeting: env.LIVE_GREETING !== "0",

    // Planner: GPT-6.3 Astra through the Responses API. "fake" is a rule-based stand-in that needs no key.
    brain: oneOf(env.BRAIN, ["astra", "fake"], apiKey ? "astra" : "fake"),
    astraModel: env.ASTRA_MODEL || "gpt-6.3-astra",
    astraEffort: env.ASTRA_EFFORT || "medium",
    // Optional separate effort for the calls that only read the user's words. Empty: same as ASTRA_EFFORT.
    // (Measured: low and medium take the same time on these calls, so there is no reason to set it.)
    astraQuickEffort: env.ASTRA_EFFORT_QUICK || "",
    astraImages: oneOf(env.ASTRA_IMAGES, ["none", "mid", "all"], control === "harness" ? "all" : "mid"),
    astraTimeoutMs: num(env.ASTRA_TIMEOUT_MS, 30000),
    // "priority" = Fast mode: quicker, twice the price. On unless ASTRA_SERVICE_TIER=default (or off) is set.
    astraServiceTier: ["default", "off", "none"].includes((env.ASTRA_SERVICE_TIER || "").toLowerCase()) ? "" : env.ASTRA_SERVICE_TIER || "priority",

    // Which utterances reach the planner.
    //   smart      - every utterance while a task is active, otherwise only what GPT-Live delegates
    //   all        - every utterance
    //   delegation - only what GPT-Live delegates
    brainTrigger: oneOf(env.BRAIN_TRIGGER, ["smart", "all", "delegation"], "smart"),
    utterSettleMs: num(env.UTTER_SETTLE_MS, 1300),

    // Robot back end. "mock" is the built-in simulation, "rua" drives real arms through a Hebbian RUA server,
    // "http" forwards to a separate robot service.
    robot: oneOf(env.ROBOT, ["mock", "rua", "http"], "mock"),

    // RUA (ROBOT=rua). The server normally listens on this computer only; reach one on another computer
    // through an SSH tunnel to the same local address. The default is the RUA 0.2.7 station
    // (so101/rua027.sh station start).
    ruaUrl: (env.RUA_API_URL || "http://127.0.0.1:18994").replace(/\/+$/, ""),
    ruaRobot: env.RUA_ROBOT || "",
    ruaToken: env.RUA_API_TOKEN || "",
    // What the RUA server calls our two arms. The planner, the prompt and the page always say "left" (the
    // helper that brings the sponge) and "right" (the arm that wipes); only the RUA back end translates.
    ruaArms: { left: env.RUA_ARM_LEFT || "ze", right: env.RUA_ARM_RIGHT || "hi" },
    ruaMainArm: env.RUA_MAIN_ARM || "", // empty: "right" if there is one, else the only arm
    ruaHelperArm: env.RUA_HELPER_ARM || "", // empty: "left" if there is one
    ruaCameras: { left: env.RUA_CAM_LEFT || "", mid: env.RUA_CAM_MID || "", right: env.RUA_CAM_RIGHT || "" },
    ruaPoses: path.resolve(ROOT, env.RUA_POSES || "config/poses.json"),
    ruaReference: path.resolve(ROOT, env.RUA_REFERENCE || "config/reference.jpg"),
    // 1 = at start-up the app gets the robot ready by itself: it reconnects the RUA controller if it is
    // offline, re-selects wrist cameras that have stopped, and switches the motors on. Faults are never cleared.
    ruaAutoEnable: env.RUA_AUTO_ENABLE === "1",
    // The station's camera preview service (dual.pair_view). Empty: leave the cameras alone.
    ruaPreviewUrl: (env.RUA_PREVIEW_URL ?? "http://127.0.0.1:18996").replace(/\/+$/, ""),
    // Which USB camera is which, for cameras the preview service has lost: "left_wrist=0x1111...,right_wrist=0x1112...".
    ruaCameraDevices: Object.fromEntries((env.RUA_CAM_DEVICES || "").split(",").map((pair) => pair.split("=").map((part) => part.trim())).filter((pair) => pair.length === 2 && pair[0] && pair[1])),
    ruaRecord: env.RUA_RECORD === "1", // record RUA sessions (needs LiveKit and FFmpeg on the server)
    // The live 3D view of the arms on the page: three.js, and each arm's URDF (meshes are read from beside it) and
    // RUA profile (for the gripper's open and closed angles). The defaults are local model and profile files.
    viewThree: path.resolve(ROOT, env.VIEW_THREE_DIR || "node_modules/three"),
    viewUrdf: {
      left: path.resolve(ROOT, env.VIEW_URDF_LEFT || "../hardware-local/registered/stock-camera/robot.urdf"),
      right: path.resolve(ROOT, env.VIEW_URDF_RIGHT || "../rua/robots/so101/model/robot-soft-gripper-camera.urdf"),
    },
    viewProfile: {
      left: path.resolve(ROOT, env.VIEW_PROFILE_LEFT || "../hardware-local/registered/ze.toml"),
      right: path.resolve(ROOT, env.VIEW_PROFILE_RIGHT || "../hardware-local/registered/pair-hi.toml"),
    },
    robotUrl: (env.ROBOT_URL || "http://127.0.0.1:8900").replace(/\/+$/, ""),
    mockSpeed: num(env.MOCK_SPEED, 1),
    // Harness only: the fastest joint speed, in degrees per second, that any move is sent with. Enforced in
    // code on every job, whatever the planner wrote. Lower it for the first runs on real arms.
    maxSpeedDps: num(env.MAX_SPEED_DPS, 45),
  };
  return { ...cfg, ...overrides };
}
