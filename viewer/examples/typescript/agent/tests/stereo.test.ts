import { afterEach, expect, test, vi } from "vitest";
import { runAgent } from "../src/run.js";
import { stationRobot, stereoCall, stereoSpec } from "../src/stereo.js";
import {
  ScriptedConversation,
  ScriptedServer,
  turn,
} from "./server-harness.js";

afterEach(() => vi.unstubAllGlobals());
const robot = "b0a77d47-e74d-4ef3-8708-98489a512288";
const frame_id = "1234567890abcdef12345678";
const wrist = "right_wrist";
const cameras = ["overview", wrist];
const point = { fixed: [100, 200], wrist: [213, 123] };
const locate = { wrist, measurement: { frame_id, point, axes: null } };
test("only the local hardware station gets the tool", () => {
  const real = `http://127.0.0.1:18994/v1/robots/${robot}`;
  expect(stationRobot(false, real)).toBeUndefined();
  expect(stationRobot(true, real)).toBe(robot);
  expect(stationRobot(true, real.replace("18994", "19028"))).toBeUndefined();
});
test("a RUA run receives the paired frames, then measures without issuing any job", async () => {
  const server = new ScriptedServer();
  server.install();
  const fallback = globalThis.fetch;
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (String(input) !== "http://127.0.0.1:18996/stereo")
      return fallback(input, init);
    const body = JSON.parse(String(init.body));
    calls.push(body);
    return Response.json(
      body.measurement === null
        ? {
            ok: true,
            frame_id,
            images: { overview: "AQ==", right_wrist: "Ag==" },
          }
        : {
            ok: true,
            frame_id,
            wrist,
            frame: "hi_base",
            xyz_mm: [300, 20, 120],
          },
    );
  });
  const convo = new ScriptedConversation([
    turn([stereoSpec.name, { wrist, measurement: null }]),
    turn([stereoSpec.name, locate]),
    turn([stereoSpec.name, locate], ["move_arms", {}]),
    turn(["finish", { outcome: "succeeded", reason: "done" }]),
  ]);
  const observe = vi.spyOn(convo, "addToolResults");
  const names: string[] = [];
  const outcome = await server.run(
    runAgent(
      {
        arm: "follower",
        task: "Measure only",
        serverUrl: "http://server",
        cameras,
        apiKey: "unused",
        provider: "openai",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        record: false,
        stereoRobot: robot,
      },
      {
        openConversation: (_, settings) => {
          names.push(...settings.tools.map((tool) => tool.name));
          return convo;
        },
      },
    ),
  );
  expect(outcome).toMatchObject({ kind: "completed" });
  expect(names).toContain("triangulate_point");
  expect(calls).toMatchObject([
    { robot, wrist, measurement: null },
    { robot, ...locate },
  ]);
  expect(observe.mock.calls[0]?.[0][0]?.cameras).toEqual({
    overview: Buffer.from([1]),
    right_wrist: Buffer.from([2]),
  });
  expect(observe.mock.calls[1]?.[0][0]?.text).toContain("hi_base");
  expect(observe.mock.calls[2]?.[0].map((r) => r.isError)).toEqual([
    true,
    true,
  ]);
});
test("rejects unselected feeds, invented depths and returned frame changes", async () => {
  const send = vi.fn(async () =>
    Response.json({ ok: true, frame_id: "old", frame: "hi_base", wrist }),
  );
  vi.stubGlobal("fetch", send);
  await expect(stereoCall(robot, robot, [wrist], locate)).rejects.toThrow();
  await expect(
    stereoCall(robot, robot, cameras, { ...locate, depth: 50 }),
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await expect(stereoCall(robot, robot, cameras, locate)).rejects.toThrow(
    "mismatched frame",
  );
});
