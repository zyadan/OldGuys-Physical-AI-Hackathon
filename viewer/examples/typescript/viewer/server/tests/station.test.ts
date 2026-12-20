import { afterEach, expect, test, vi } from "vitest";
import { baseBindings, stationRoutes } from "../src/station.js";

afterEach(() => {
  vi.unstubAllGlobals();
});
test("hi stays at zero and ze has the same positive Y in both layouts", () => {
  const right = { base_pose: { position_meters: [0, 0, 0], yaw_radians: 0 } };
  const left = {
    base_pose: { position_meters: [0, 0.1535, 0], yaw_radians: 0 },
  };
  expect(baseBindings("hi", null)).toEqual({ hi: right });
  expect(baseBindings("ze", 153.5)).toEqual({ ze: left });
  expect(baseBindings("both", 153.5)).toEqual({ ze: left, hi: right });
  for (const mm of [null, 0, -1, Infinity, NaN])
    expect(() => baseBindings("both", mm)).toThrow();
});

const origin = "http://127.0.0.1:19030";
function fixture(parked = true, mode = "disabled", age = 2) {
  const rebind = vi.fn(async () => {});
  const app = stationRoutes(
    JSON.stringify({
      simulation: true,
      ports: {},
      preview: 19031,
      spacing: "/dev/null/no-measurement",
    }),
    "test",
    "http://127.0.0.1:19028",
    origin,
    () => false,
    rebind,
  );
  const getStatus = () =>
    Response.json({
      desired: { revision: 3, configuration: { parked, arms: { hi: {} } } },
      applied_revision: 3,
      active_arms: parked ? [] : ["hi"],
      controller: { phase: parked ? "unavailable" : "online" },
      arm_modes: { hi: mode },
      feedback_age_ms: { hi: age },
    });
  const send = vi.fn(async (_url: string, _options: RequestInit) =>
    getStatus(),
  );
  vi.stubGlobal("fetch", send);
  const change = (
    action: string,
    selection: string,
    revision = 3,
    source = origin,
  ) =>
    app.request("/api/station/layout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: source },
      body: JSON.stringify({
        action,
        selection,
        revision,
        spacing: null,
        confirmed: true,
      }),
    });
  return { change, send, rebind };
}
test("rejects stale, cross-origin and unmeasured layouts before a controller write", async () => {
  const { change, send } = fixture();
  expect((await change("connect", "hi", 3, "http://example.org")).status).toBe(
    403,
  );
  expect((await change("connect", "hi", 2)).status).toBe(409);
  expect((await change("connect", "both")).status).toBe(409);
  expect(send.mock.calls.every(([, r]) => !r.method)).toBe(true);
});
test("will not detach a holding arm or one without recent feedback", async () => {
  for (const [mode, age] of [
    ["holding", 10],
    ["disabled", 500],
  ] as const) {
    const { change, send } = fixture(false, mode, age);
    expect((await change("park", "hi")).status).toBe(409);
    expect(send.mock.calls).toHaveLength(1);
  }
});
test("hi alone requires no spacing and writes only the controller layout", async () => {
  const { change, send, rebind } = fixture();
  send
    .mockImplementationOnce(
      send.getMockImplementation() ?? (() => Promise.reject()),
    )
    .mockResolvedValueOnce(Response.json({ revision: 4 }))
    .mockResolvedValueOnce(
      Response.json({
        desired: {
          revision: 4,
          configuration: { parked: false, arms: { hi: {} } },
        },
        applied_revision: 4,
        active_arms: ["hi"],
        controller: { phase: "online" },
        arm_modes: { hi: "disabled" },
        feedback_age_ms: { hi: 1 },
      }),
    );
  expect((await change("connect", "hi")).status).toBe(200);
  const request = send.mock.calls[1];
  expect(request?.[0]).toBe(
    "http://127.0.0.1:19028/v1/controllers/main/configuration",
  );
  expect(request?.[1]).toMatchObject({
    method: "PUT",
    headers: { "If-Match": '"3"', "X-Rua-Confirm-Layout": "true" },
  });
  expect(JSON.parse(String(request?.[1].body))).toEqual({
    parked: false,
    arms: {
      hi: { base_pose: { position_meters: [0, 0, 0], yaw_radians: 0 } },
    },
  });
  expect(send.mock.calls).toHaveLength(3);
  expect(rebind).toHaveBeenCalledOnce();
});
