import { AstraSession } from "./astra_ws.js";
import { sidePrompt, sideTool, stepTool, systemPrompt } from "./prompts.js";
import { ScriptedPlanner } from "./scripted.js";

// Responses API models with image input and function calling. The UI receives
// these same choices, never credentials or a configurable provider URL.
const gpt5 = ["none", "low", "medium", "high", "xhigh"];
export const PLANNERS = {
  "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-5.5": gpt5,
  "gpt-5.4": gpt5,
  "gpt-5.4-mini": gpt5,
};

export function makePlanners({ cfg, scene, robot, client, session = (options) => new AstraSession(options) }, model, effort) {
  if (!model) return { model: new ScriptedPlanner({ scene }), side: new ScriptedPlanner({ scene }) };
  const options = { client, model, effort, serviceTier: cfg.astraServiceTier, timeoutMs: cfg.astraTimeoutMs };
  return {
    model: session({ ...options, instructions: systemPrompt(scene, "en", cfg.brief), tools: [stepTool(robot.toolSpecs(), scene)], standby: true }),
    side: session({ ...options, instructions: sidePrompt(scene), tools: [sideTool()] }),
  };
}
