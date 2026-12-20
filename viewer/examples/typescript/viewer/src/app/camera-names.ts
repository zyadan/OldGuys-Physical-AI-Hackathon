type Assignments = Record<string, string>;
const names = {
  left_wrist: "Left wrist · ze",
  right_wrist: "Right wrist · hi",
} as const;
const wrists = ["left_wrist", "right_wrist"] as const;
const storageKey = "rua:station:last-wrist-sources:ze-hi:v1";

// Port IDs distinguish identical USB cameras. A remembered label is only a hint.
// It never selects a device or authorizes a measurement.
export function rememberWrists(selection: Assignments) {
  if (typeof window === "undefined") return;
  try {
    const previous = window.localStorage.getItem(storageKey);
    const next = mergeWrists(readWrists(), selection);
    const serialized = JSON.stringify(next);
    if (previous !== serialized)
      window.localStorage.setItem(storageKey, serialized);
  } catch {
    // Current assignments still work when browser storage is unavailable.
  }
}
export function readWrists(): Assignments {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(storageKey) ?? "{}",
    );
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const saved = value as Record<string, unknown>;
      return Object.fromEntries(
        wrists.flatMap((k) =>
          typeof saved[k] === "string" ? [[k, saved[k]]] : [],
        ),
      );
    }
  } catch {
    // A missing or invalid cache cannot affect live device identities.
  }
  return {};
}
export function mergeWrists(saved: Assignments, live: Assignments) {
  const result: Assignments = {};
  for (const role of wrists) {
    const id = live[role] || saved[role];
    if (id && (live[role] || !Object.values(live).includes(id)))
      result[role] = id;
  }
  return result;
}
export function cameraName(
  id: string,
  live: Assignments,
  saved: Assignments,
  ids: string[],
  fixed: boolean,
) {
  if (fixed && ids.length === 1) return "D405 · Overview";
  for (const role of wrists) if (live[role] === id) return names[role];
  const short = id.replace(/^0x/i, "").slice(0, 4);
  const suffix =
    ids.filter((candidate) => candidate.replace(/^0x/i, "").startsWith(short))
      .length === 1
      ? short
      : id;
  for (const role of wrists) {
    if (!live[role] && saved[role] === id)
      return `Last: ${names[role]} · ${suffix}`;
  }
  return `${fixed ? "D405" : "USB camera"} · ${suffix}`;
}
