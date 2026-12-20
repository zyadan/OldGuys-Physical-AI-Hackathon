// The RUA back end against a stand-in SDK: what it sends to the server and what it hands back to the planner.
// No RUA server, no API calls, no sound. A real server is checked with `node scripts/rua_check.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { RuaBackend, resolveArmNames } from "../server/harness/rua_backend.js";
import { World, loadScene } from "../server/harness/world.js";

/** A fake of the parts of the hebbian-rua SDK the back end uses. It records every call. */
function fakeSdk(armsOnServer) {
  const calls = { tools: null, observe: [], execute: [], stops: [], connected: 0, closed: 0 };
  const state = { arms: armsOnServer.map((arm, i) => ({ arm, mode: "holding", gripper_opening: 0.5, tool: { position: [0.15, i === 0 ? 0.19 : -0.19, 0.14] } })) };
  const connection = {
    state: async () => state,
    onState() {},
    connectToRobot: async () => {
      calls.connected += 1;
    },
    close: () => {
      calls.closed += 1;
    },
    arm: (name) => ({
      stop: async () => {
        calls.stops.push(name);
      },
    }),
  };
  return {
    calls,
    connectRobot: async () => connection,
    createRobotTools(options) {
      calls.tools = options;
      return {
        observe: async (text) => {
          calls.observe.push(text);
          return {
            text: `{"arms":[{"arm":"${armsOnServer[0]}","mode":"holding"},{"arm":"${armsOnServer[1]}","mode":"holding"}],"notes":${JSON.stringify(text?.note ? [text.note] : [])}}`,
            cameras: { overview: new Uint8Array([255, 216, 255, 217]) },
            revisions: Object.fromEntries(armsOnServer.map((arm) => [arm, 7])),
          };
        },
        execute: async (toolCalls, revisions) => {
          calls.execute.push({ toolCalls, revisions });
          return [{ text: `{"state":"completed","arms":[{"arm":"${armsOnServer[1]}","stopped_short":false}]}`, isError: false, interrupted: false }];
        },
        cancelActiveJobs: async () => {},
      };
    },
  };
}

function backend(sdk, arms) {
  const scene = loadScene(null);
  return new RuaBackend({ url: "http://127.0.0.1:18994", cameras: { left: "", mid: "overview", right: "" }, arms, scene, world: new World(scene), sdk });
}

test("arm names: ze and ran on the server are driven as left and right", async () => {
  const sdk = fakeSdk(["ze", "ran"]);
  const robot = backend(sdk, { left: "ze", right: "ran" });

  const observed = await robot.observe();
  assert.deepEqual(sdk.calls.tools.jobScope, { kind: "named", arms: ["ze", "ran"] });
  assert.equal(sdk.calls.tools.arm, "ran", "the wiping arm is the server's ran");
  assert.match(observed.text, /"arm":"left"/);
  assert.match(observed.text, /"arm":"right"/);
  assert.doesNotMatch(observed.text, /"arm":"(ze|ran)"/, "the planner reads left and right only");
  assert.match(observed.text, /always write left and right/, "one line tells the planner about the server's names");
  assert.ok(observed.images.mid, "the overview frame arrives in the mid slot");

  const job = {
    purpose: "test",
    steps: [{ arms: { left: { gripper_opening: 1 } } }, { arms: { right: { goal: { position_mm: [200, -200, 120] }, gripper_opening: 0.8, waypoints: [{ gripper_opening: 1 }, { gripper_opening: 0.25 }] } } }],
  };
  const result = await robot.runJob(job);
  const sent = sdk.calls.execute[0];
  assert.deepEqual(Object.keys(sent.toolCalls[0].arguments.steps[0].arms), ["ze"]);
  assert.deepEqual(Object.keys(sent.toolCalls[0].arguments.steps[1].arms), ["ran"]);
  const [left, right] = sent.toolCalls[0].arguments.steps;
  assert.equal(left.arms.ze.gripper_opening, 0.5);
  assert.equal(right.arms.ran.gripper_opening, 0.5);
  assert.deepEqual(right.arms.ran.waypoints.map((p) => p.gripper_opening), [0.5, 0.25]);
  assert.equal(job.steps[0].arms.left.gripper_opening, 1);
  assert.deepEqual(sent.revisions, { ze: 7, ran: 7 }, "revisions go back under the server's names");
  assert.deepEqual(Object.keys(job.steps[0].arms), ["left"], "the planner's own job object is not changed");
  assert.equal(result.ok, true);
  assert.match(result.text, /"arm":"right"/);

  await robot.previewPose({ arm: "right", poses: [{ pose: { position_mm: [200, -200, 120] } }] });
  assert.equal(sdk.calls.execute[1].toolCalls[0].arguments.arm, "ran");

  await robot.stop();
  assert.deepEqual(sdk.calls.stops.sort(), ["ran", "ze"]);

  const view = robot.armsView();
  assert.deepEqual(view.left.pos, [150, 190, 140], "the server's ze shows as the left arm, in millimetres");
  assert.deepEqual(view.right.pos, [150, -190, 140]);
});

test("arm names: a server that says left and right needs no settings", async () => {
  const sdk = fakeSdk(["left", "right"]);
  const robot = backend(sdk, { left: "ze", right: "ran" });
  const observed = await robot.observe();
  assert.deepEqual(sdk.calls.tools.jobScope.arms, ["left", "right"]);
  assert.doesNotMatch(observed.text, /Arm names/, "no note when nothing is renamed");
  await robot.runJob({ purpose: "test", steps: [{ arms: { right: { gripper_opening: 0 } } }] });
  assert.deepEqual(Object.keys(sdk.calls.execute[0].toolCalls[0].arguments.steps[0].arms), ["right"]);
});

test("arm names: a server with only one of the two arms is refused with a message that says what to do", async () => {
  const sdk = fakeSdk(["ze"]);
  const robot = backend(sdk, { left: "ze", right: "ran" });
  const started = await robot.start();
  assert.equal(started.ok, false);
  assert.match(started.detail, /"ze"/);
  assert.match(started.detail, /right = "ran"/);
  assert.match(started.detail, /RUA_ARM_LEFT/);
  assert.equal(sdk.calls.closed, 1, "the half-open connection is closed");
  assert.equal(sdk.calls.connected, 0, "no session is started on a server that cannot be used");

  assert.throws(() => resolveArmNames({ left: "ze", right: "ze" }, ["ze", "ran"]), /two different arms/);
  assert.deepEqual(resolveArmNames({ left: "ze", right: "ran" }, ["ran", "ze"]), { left: "ze", right: "ran" });
});
