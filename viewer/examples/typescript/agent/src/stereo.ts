import { z } from "zod";
import type { ToolSpec } from "./providers/types.js";

const uv = z.array(z.number().finite().nonnegative()).length(2);
const marks = z.strictObject({ fixed: uv, wrist: uv });
const argumentsSchema = z.strictObject({
  wrist: z.enum(["left_wrist", "right_wrist"]),
  measurement: z
    .strictObject({
      frame_id: z.string().regex(/^[0-9a-f]{24}$/),
      point: marks,
      axes: z.strictObject({ x: marks, xy: marks }).nullable(),
    })
    .nullable(),
});
const { $schema: _dialect, ...parametersSchema } = z.toJSONSchema(
  argumentsSchema,
  { io: "input" },
);
export const stereoSpec: ToolSpec = {
  name: "triangulate_point",
  description:
    "Optional read-only D405 check. Use only when the operator requests triangulation. Call alone with wrist (left_wrist=ze or right_wrist=hi) and measurement=null for a fresh fixed overview + wrist pair of a stationary scene. Then call with the returned frame_id and point={fixed:[u,v],wrist:[u,v]} for the SAME visible feature in those two images, original pixels from top left. Set axes=null for position only, or add two more correspondences x and xy defining +X and the positive XY half-plane. Only validated points in hi_base are returned. Not a grasp or motion target. Do not use if the scene changed.",
  parametersSchema,
};

export function stationRobot(enabled: boolean, serverUrl: string) {
  if (!enabled) return undefined;
  const match =
    /^http:\/\/127\.0\.0\.1:18994\/v1\/robots\/([a-f\d-]{36})\/?$/i.exec(
      serverUrl,
    );
  return match ? z.uuid().parse(match[1]) : undefined;
}

const reply = z
  .object({
    ok: z.boolean(),
    images: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();
export async function stereoCall(
  robot: string,
  run: string,
  cameras: readonly string[],
  args: unknown,
) {
  const input = argumentsSchema.parse(args);
  if (!cameras.includes("overview") || !cameras.includes(input.wrist))
    throw new Error("Include overview and the selected wrist in this run.");
  const local = "http://127.0.0.1:18996";
  const response = await fetch(`${local}/stereo`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(7000),
    headers: { "Content-Type": "application/json", Origin: local },
    body: JSON.stringify({ robot, run, ...input }),
  });
  if (!response.ok)
    throw new Error("The station stereo service is unavailable.");
  const { images, ...data } = reply.parse(await response.json());
  if (!data.ok) return { ok: false, text: JSON.stringify(data) };
  if (input.measurement === null) {
    const wristJpeg = images?.[input.wrist];
    if (!images?.["overview"] || !wristJpeg)
      throw new Error("Pair capture failed.");
    return {
      ok: true,
      text: JSON.stringify(data),
      cameras: {
        overview: Buffer.from(images["overview"], "base64"),
        [input.wrist]: Buffer.from(wristJpeg, "base64"),
      },
    };
  }
  if (
    data["frame"] !== "hi_base" ||
    data["frame_id"] !== input.measurement.frame_id ||
    data["wrist"] !== input.wrist
  )
    throw new Error("Rejected a mismatched frame.");
  return { ok: true, text: JSON.stringify(data) };
}
