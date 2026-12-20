# Control loop

The browser sends typed requests and voice transcripts to the orchestrator. The orchestrator checks local stop phrases before delegating planning work. A request can interrupt a pending decision. The harness checks that the decision is still current before dispatch.

## One job at a time

1. The [workflow](server/harness/workflow.js) selects a subtask for the active scene.
2. The [harness](server/harness/harness.js) gathers the robot state, the latest observations and operator instructions.
3. The [planner](server/harness/planner.js) uses either simulation rules or an OpenAI model. The [gripper limits](server/harness/gripper.js) and speed checks constrain jobs before dispatch.
4. The [RUA backend](server/harness/rua_backend.js) maps logical left and right roles to the station's arm names. The [stand-in](server/harness/standin.js) executes simulated jobs using the same command structure.
5. The console reports the outcome and advances the task. During wet wiping, reaching alternating endpoints advances the pass counter. A pause and a return to contact do not count as an extra pass.

## Modes

The main server can host separate hardware and simulation sessions. The console routes each tab to the selected session. Tabs in the same mode share its task. Resetting the simulated scene has no effect on motor power or controller faults.

The full fixed routine has six visible stages and nine internal tasks, including parking. The simulation runs the wet-wipe stages only. Simulated contact and soil estimates come from the [world model](server/harness/world.js). The arms have no force sensing. A soft wipe can slip, fold or roll, and visual estimates can miss residue. A human operator must check contact, grasp stability and clearance.

## Camera geometry

The camera row shows the left wrist, fixed D405 and right wrist. A wrist image and the fixed view can triangulate a point when the two views are calibrated and synchronized. The [stereo tool](../so101/rua027/STEREO.md) compares the result with measured depth. The task does not automatically invoke that tool.
