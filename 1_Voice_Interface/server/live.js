// Creates the GPT-Live session. The browser sends its WebRTC offer here; the API key never leaves the server.
import { liveGreeting, livePersona } from "./prompts.js";

export function liveSessionConfig(cfg) {
  const delegation = { type: "client" }; // our app runs the backend work: Astra plus the robot
  if (cfg.liveAckDelayMs !== null) delegation.acknowledgement_delay_ms = cfg.liveAckDelayMs;
  const session = {
    model: cfg.liveModel,
    instructions: livePersona(cfg.voiceLang),
    delegation,
  };
  if (cfg.wipeOnly) {
    session.instructions += "\nThis is a simulation. Use only one wet wipe. The left arm places it in the orange tray. The right arm makes three round trips, discards the wipe in the blue box, and both arms park. Report only confirmed progress.";
  }
  // WebRTC negotiates the audio format itself, so only the voice is set here.
  if (cfg.liveVoice) session.audio = { output: { voice: cfg.liveVoice } };
  if (cfg.liveSpeechEagerness) session.speech_eagerness = cfg.liveSpeechEagerness;
  if (cfg.liveGreeting) {
    session.input = [{ type: "message", role: "developer", content: [{ type: "input_text", text: liveGreeting(cfg.voiceLang) }] }];
  }
  return session;
}

/** Exchange the browser's SDP offer for an answer. Returns { session: { id }, transport: { type, sdp } }. */
export async function createLiveSession(client, cfg, sdpOffer) {
  const result = await client.live.create(
    { session: liveSessionConfig(cfg), transport: { type: "webrtc", sdp: sdpOffer } },
    { maxRetries: 0, timeout: 20000 },
  );
  return { session: { id: result.session.id }, transport: { type: "webrtc", sdp: result.transport.sdp } };
}
