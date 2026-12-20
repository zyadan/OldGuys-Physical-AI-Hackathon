import { z } from "zod";

export const mount = z.number().positive().finite();
export const roles = ["left_wrist", "overview", "right_wrist"] as const;
export const arms = ["ze", "hi"] as const;
export type Arm = (typeof arms)[number];
export const selection = z.enum(["ze", "hi", "both"]);
export type Selection = z.infer<typeof selection>;
export const stationStatus = z.object({
  simulation: z.boolean(),
  spacing: mount.nullable(),
  revision: z.number().int(),
  parked: z.boolean(),
  active: z.array(z.enum(arms)),
  detected: z.array(z.enum(arms)),
  phase: z.string(),
  modes: z.record(z.string(), z.string()),
  fresh: z.array(z.enum(arms)),
  cameras: z
    .object({
      devices: z.record(z.string(), z.string()),
      selection: z.record(z.string(), z.string()),
    })
    .nullable(),
});
export type StationStatus = z.infer<typeof stationStatus>;
export function members(value: Selection): Arm[] {
  return value === "both" ? [...arms] : [value];
}
