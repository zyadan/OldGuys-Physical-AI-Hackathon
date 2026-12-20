// Normalized RUA targets. Never clamp sensor readings or scale a closing command.
export const OPEN = 0.5;

export function limitOpenings(job) {
  for (const step of Array.isArray(job?.steps) ? job.steps : []) {
    for (const action of Object.values(step?.arms ?? {})) {
      for (const point of [action, ...(Array.isArray(action?.waypoints) ? action.waypoints : [])]) {
        const target = point?.gripper_opening;
        if (target == null) continue;
        if (!Number.isFinite(target) || target < 0) throw new Error("Invalid gripper opening");
        if (target > OPEN) point.gripper_opening = OPEN;
      }
    }
  }
  return job;
}
