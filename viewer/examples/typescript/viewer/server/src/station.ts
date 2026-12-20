import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  arms,
  members,
  mount,
  roles,
  type Selection,
  selection,
  stationStatus,
} from "../../shared/station.js";

const settings = z.object({
  simulation: z.boolean(),
  ports: z.record(z.string(), z.string()),
  preview: z.number().int(),
  spacing: z.string(),
});
const layout = z.object({
  revision: z.number().int().positive(),
  action: z.enum(["connect", "park", "measure"]),
  selection,
  spacing: mount.nullable(),
  confirmed: z.literal(true),
});
const binding = z.object({ role: z.enum(roles), index: z.string().max(160) });
const status = z.object({
  desired: z.object({
    revision: z.number().int(),
    configuration: z
      .object({ parked: z.boolean(), arms: z.record(z.string(), z.unknown()) })
      .passthrough(),
  }),
  applied_revision: z.number().nullable(),
  active_arms: z.array(z.enum(arms)),
  controller: z.object({ phase: z.string() }),
  arm_modes: z.record(z.string(), z.string()),
  feedback_age_ms: z.record(z.string(), z.number()),
});

export function baseBindings(selected: Selection, spacing: number | null) {
  return Object.fromEntries(
    members(selected).map((arm) => {
      const y = arm === "hi" ? 0 : mount.parse(spacing) / 1000;
      return [
        arm,
        { base_pose: { position_meters: [0, y, 0], yaw_radians: 0 } },
      ];
    }),
  );
}

export function stationRoutes(
  config: string,
  token: string | undefined,
  apiUrl: string,
  origin: string,
  running: () => boolean,
  rebind: () => Promise<void>,
) {
  const { simulation, ports, preview, spacing } = settings.parse(
    JSON.parse(config),
  );
  const expected = simulation ? 19028 : 18994;
  if (
    !token ||
    apiUrl !== `http://127.0.0.1:${expected}` ||
    preview !== (simulation ? 19031 : 18996)
  )
    throw new Error("Use the local station launcher.");
  const operator = `${apiUrl}/v1/controllers/main/configuration`;
  const cameras = `http://127.0.0.1:${preview}`;
  const headers = { Authorization: `Bearer ${token}` };
  const options = { redirect: "error" as const };
  async function inspect() {
    const res = await fetch(`${operator}/status`, {
      ...options,
      headers,
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) throw new Error("Controller status unavailable.");
    return status.parse(await res.json());
  }
  function detected() {
    return arms.filter((a) => simulation || existsSync(ports[a] ?? ""));
  }
  async function measurement() {
    if (!existsSync(spacing)) return null;
    return mount.parse(JSON.parse(await readFile(spacing, "utf8")));
  }
  async function devices() {
    const res = await fetch(`${cameras}/devices`, {
      ...options,
      signal: AbortSignal.timeout(1800),
    });
    if (!res.ok) throw new Error("Camera service unavailable.");
    return stationStatus.shape.cameras.parse(await res.json());
  }
  let changing = false;
  let revision = 0;
  const routes = new Hono();
  routes.use("/api/station/*", bodyLimit({ maxSize: 1024 }));
  routes.onError((error, c) =>
    c.json(
      {
        detail:
          error instanceof z.ZodError
            ? "Invalid station configuration."
            : error.message,
      },
      409,
    ),
  );
  routes.get("/api/station", async (c) => {
    const [info, video, mm] = await Promise.all([
      inspect(),
      devices().catch(() => null),
      measurement(),
    ]);
    const { desired, active_arms: active, arm_modes: modes } = info;
    if (!changing && revision === 0) revision = desired.revision;
    return c.json(
      stationStatus.parse({
        simulation,
        spacing: mm,
        revision: desired.revision,
        parked: desired.configuration.parked,
        active,
        detected: detected(),
        modes,
        phase: info.controller.phase,
        fresh: active.filter(
          (a) =>
            info.controller.phase === "online" &&
            (info.feedback_age_ms[a] ?? Infinity) < 500,
        ),
        cameras: video,
      }),
    );
  });
  routes.get("/api/station/frame/:role", async (c) => {
    const role = z.enum(roles).parse(c.req.param("role"));
    const res = await fetch(`${cameras}/preview/${role}`, {
      ...options,
      signal: AbortSignal.timeout(1600),
    });
    if (!res.ok || res.headers.get("content-type") !== "image/jpeg")
      return c.body(null, 503);
    return new Response(res.body, {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
    });
  });
  routes.use("/api/station/*", async (c, next) => {
    if (
      c.req.header("origin") !== origin ||
      c.req.header("content-type") !== "application/json"
    )
      return c.json({ detail: "Use the local workspace." }, 403);
    await next();
    return c.res;
  });
  routes.post("/api/station/camera", async (c) => {
    const change = binding.parse(await c.req.json());
    const label = (await devices())?.devices[change.index];
    if (
      change.index &&
      (!label ||
        (change.role === "overview"
          ? !/realsense.*405/i.test(label)
          : /realsense/i.test(label)))
    )
      return c.json({ detail: "Select the camera matching this role." }, 409);
    const res = await fetch(`${cameras}/video`, {
      ...options,
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: cameras },
      body: JSON.stringify(change),
      signal: AbortSignal.timeout(9000),
    });
    return res.ok
      ? c.json({ ok: true })
      : c.json({ detail: "Camera busy or unavailable." }, 409);
  });
  routes.post("/api/station/layout", async (c) => {
    const change = layout.parse(await c.req.json());
    if (changing || running())
      return c.json(
        { detail: "Finish the current run or layout change first." },
        409,
      );
    changing = true;
    try {
      const info = await inspect();
      const { desired } = info;
      if (
        desired.revision !== change.revision ||
        desired.revision !== info.applied_revision
      )
        throw new Error("Layout changed. Refresh the workspace.");
      const current = desired.configuration;
      const park = change.action === "park";
      if (park === current.parked)
        throw new Error("Disconnect before changing the layout.");
      if (change.action === "measure") {
        const mm = mount.parse(change.spacing);
        await writeFile(`${spacing}.next`, JSON.stringify(mm), { mode: 0o600 });
        await rename(`${spacing}.next`, spacing);
        return c.json({ ok: true });
      }
      const target = { ...current, parked: park };
      if (park) {
        if (
          info.active_arms.some(
            (a) =>
              info.arm_modes[a] !== "disabled" ||
              (info.feedback_age_ms[a] ?? Infinity) >= 500,
          )
        )
          throw new Error(
            "Support and disable every arm, then wait for fresh feedback.",
          );
      } else {
        const available = detected();
        if (!members(change.selection).every((a) => available.includes(a)))
          throw new Error("Plug in the selected SO-101 adapters first.");
        if (change.spacing !== (await measurement()))
          throw new Error("Mount measurement changed. Refresh first.");
        if (change.selection !== "hi" && !change.spacing)
          throw new Error("Measure the base centers first.");
        target.arms = baseBindings(change.selection, change.spacing);
        if (!simulation && change.selection !== "ze") {
          const other = await fetch("http://127.0.0.1:8792/v1/robots", {
            ...options,
            signal: AbortSignal.timeout(1300),
          })
            .then(() => true)
            .catch(
              (error: unknown) =>
                !(
                  error instanceof TypeError &&
                  (error.cause as NodeJS.ErrnoException)?.code ===
                    "ECONNREFUSED"
                ),
            );
          if (other)
            throw new Error(
              "Close the standalone controller on port 8792 before attaching hi.",
            );
        }
      }
      const response = await fetch(operator, {
        ...options,
        method: "PUT",
        signal: AbortSignal.timeout(20000),
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "If-Match": `"${desired.revision}"`,
          "X-Rua-Confirm-Layout": "true",
        },
        body: JSON.stringify(target),
      });
      if (!response.ok) throw new Error((await response.text()).slice(0, 300));
      revision = 0;
      await rebind();
      const applied = await inspect();
      if (
        applied.applied_revision !== desired.revision + 1 ||
        applied.desired.configuration.parked !== park
      )
        throw new Error(
          "The controller has not applied this layout. Check its status.",
        );
      revision = applied.applied_revision;
      return c.json({ ok: true });
    } finally {
      changing = false;
    }
  });
  // Only a workspace that has seen the current layout may begin control.
  routes.use("/api/*", async (c, next) => {
    if (
      c.req.method === "POST" &&
      [
        "/api/runs",
        "/api/manual/request",
        "/api/controller/reconnect",
      ].includes(c.req.path)
    ) {
      const manual =
        c.req.path === "/api/manual/request"
          ? await c.req.raw
              .clone()
              .json()
              .catch(() => null)
          : null;
      const exempt =
        manual &&
        (["heartbeat", "cancel", "disconnect", "disconnect_everyone"].includes(
          manual.kind,
        ) ||
          (manual.kind === "power" &&
            ["stop", "disable", "disableImmediately"].includes(manual.action)));
      if (
        !exempt &&
        (changing ||
          !revision ||
          c.req.header("X-Station-Layout") !== String(revision))
      )
        return c.json({ detail: "Reload the current arm layout." }, 409);
    }
    await next();
    return c.res;
  });
  return routes;
}
