import { englishDetail } from "./english.js";
// Live 3D view of both arms: each arm's own URDF and meshes, posed from RUA's joint feedback several times a
// second, in one station frame (origin at the right arm's base, +X forward, +Y left, +Z up). The boxes, the
// wipes and the model are drawn where the scene file says they are, using the estimated print and tray dimensions.
import { overviewCamera, wristFovY } from "./workstation.js";
import { buildProps } from "./props3d.js";
import * as T from "three";
import { OrbitControls } from "/three/OrbitControls.js";
import { STLLoader } from "/three/STLLoader.js";

const COLORS = { left: 0xe99c43, right: 0x259b91 };
const numbers = (element, attribute) => (element?.getAttribute(attribute) || "0 0 0").trim().split(/\s+/).map(Number);

function place(object, xml) {
  const origin = xml.querySelector(":scope > origin");
  object.position.fromArray(numbers(origin, "xyz"));
  object.rotation.set(...numbers(origin, "rpy"), "ZYX");
}

/** One arm from its URDF. Returns the root group and a function that sets its joint angles. */
async function buildArm(urdfUrl, color, loader) {
  const folder = urdfUrl.slice(0, urdfUrl.lastIndexOf("/") + 1);
  const xml = new DOMParser().parseFromString(await (await fetch(urdfUrl)).text(), "application/xml");
  const links = {};
  const joints = {};
  const jobs = [];
  for (const link of xml.querySelectorAll("robot > link")) {
    const name = link.getAttribute("name");
    const group = (links[name] = new T.Group());
    for (const visual of link.querySelectorAll(":scope > visual")) {
      const file = visual.querySelector("mesh")?.getAttribute("filename");
      jobs.push(
        (async () => {
          const geometry = file ? await loader.loadAsync(folder + file) : new T.BoxGeometry(...numbers(visual.querySelector("box"), "size"));
          const tint = name.includes("camera") ? 0x203342 : /sts3215/.test(file ?? "") ? 0x292e35 : color;
          const mesh = new T.Mesh(geometry, new T.MeshStandardMaterial({ color: tint, roughness: 0.68 }));
          mesh.castShadow = mesh.receiveShadow = true;
          place(mesh, visual);
          group.add(mesh);
        })().catch(() => {}),
      );
    }
  }
  let root = null;
  const children = new Set();
  for (const joint of xml.querySelectorAll("robot > joint")) {
    const frame = new T.Group();
    const child = links[joint.querySelector("child").getAttribute("link")];
    const parent = links[joint.querySelector("parent").getAttribute("link")];
    if (!child || !parent) continue;
    place(frame, joint);
    parent.add(frame);
    frame.add(child);
    children.add(child);
    if (joint.getAttribute("type") !== "fixed") {
      const limit = joint.querySelector("limit");
      joints[joint.getAttribute("name")] = {
        link: child,
        axis: new T.Vector3(...numbers(joint.querySelector("axis"), "xyz")).normalize(),
        lower: Number(limit?.getAttribute("lower") ?? -Math.PI),
        upper: Number(limit?.getAttribute("upper") ?? Math.PI),
        now: 0,
        goal: 0,
      };
    }
  }
  root = links.base_link ?? Object.values(links).find((link) => !children.has(link));
  await Promise.all(jobs);
  const group = new T.Group();
  group.add(root);
  const set = (joint, angle) => {
    joint.now = angle;
    joint.link.quaternion.setFromAxisAngle(joint.axis, angle);
  };
  return {
    group,
    joints,
    cameraBoard: links.wrist_camera_board_link,
    tip: links.gripper_frame_link ?? links.gripper_link ?? root,
    /** Where the joints should go; `step` moves them there over a few frames so 10 Hz feedback looks continuous. */
    pose(angles, jump = false) {
      for (const [name, joint] of Object.entries(joints)) {
        if (typeof angles?.[name] !== "number") continue;
        joint.goal = angles[name];
        if (jump) set(joint, joint.goal);
      }
    },
    /** One animation frame. Returns true while something is still moving. */
    step() {
      let moving = false;
      for (const joint of Object.values(joints)) {
        const gap = joint.goal - joint.now;
        if (Math.abs(gap) < 1e-4) continue;
        set(joint, Math.abs(gap) < 2e-3 ? joint.goal : joint.now + gap * 0.3);
        moving = true;
      }
      return moving;
    },
    set,
  };
}

const ARM_JOINTS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll"];
// The direction the gripper points, in the tool frame of the SO-101 model (checked against RUA's own "approach").
const APPROACH_LOCAL = new T.Vector3(0, 0, 1);

/**
 * Joint angles that put the tool at a position with a given pointing direction. The simulation only knows tool
 * poses, so this is what lets the same 3D model move there. Damped least squares on a numeric Jacobian, started
 * from the last answer.
 */
const AIM = 0.02; // how much the pointing direction counts against position: 1 of direction error = 2 cm

function makeSolver(arm) {
  const joints = ARM_JOINTS.map((name) => arm.joints[name]).filter(Boolean);
  // A bent-elbow start keeps the solver on the natural "elbow up" side.
  // The real arms reach a little past the URDF's limits (the wrist bends to 1.83 rad), so allow the same here.
  const lower = joints.map((joint) => joint.lower - 0.35);
  const upper = joints.map((joint) => joint.upper + 0.35);
  const seed = [0, -0.6, 0.9, 0.9, 0].slice(0, joints.length);
  let q = seed.slice();
  let lastApproach;
  const position = new T.Vector3();
  const direction = new T.Vector3();
  const measure = (angles) => {
    joints.forEach((joint, index) => joint.link.quaternion.setFromAxisAngle(joint.axis, angles[index]));
    arm.group.updateMatrixWorld(true);
    arm.tip.getWorldPosition(position);
    direction.copy(APPROACH_LOCAL).transformDirection(arm.tip.matrixWorld);
    return [position.x, position.y, position.z, direction.x * AIM, direction.y * AIM, direction.z * AIM];
  };
  return (target, approach) => {
    // A quarter turn between tray and groove can trap the solver on the
    // opposite elbow branch. Restart there, still easing the displayed angles.
    if (lastApproach && approach.reduce((dot, value, i) => dot + value * lastApproach[i], 0) < 0.5) q = seed.slice();
    lastApproach = approach;
    const want = [target[0], target[1], target[2], approach[0] * AIM, approach[1] * AIM, approach[2] * AIM];
    for (let round = 0; round < 25; round += 1) {
      const have = measure(q);
      const error = want.map((value, index) => value - have[index]);
      if (Math.hypot(...error) < 5e-4) break;
      const columns = q.map((_, index) => {
        const nudged = q.slice();
        nudged[index] += 1e-3;
        const moved = measure(nudged);
        return moved.map((value, row) => (value - have[row]) / 1e-3);
      });
      // A small neutral-pose penalty keeps the displayed shoulder and elbow
      // away from their stops when the wrist changes orientation at the tray.
      // This solver is used only to draw simulated joints, never to drive motors.
      const posture = 0.000025;
      const size = q.length;
      const matrix = columns.map((a, i) => [...columns.map((b, j) => a.reduce((sum, value, row) => sum + value * b[row], 0) + (i === j ? 4e-4 + posture : 0)), a.reduce((sum, value, row) => sum + value * error[row], -posture * q[i])]);
      for (let i = 0; i < size; i += 1) {
        let pivot = i;
        for (let r = i + 1; r < size; r += 1) if (Math.abs(matrix[r][i]) > Math.abs(matrix[pivot][i])) pivot = r;
        [matrix[i], matrix[pivot]] = [matrix[pivot], matrix[i]];
        if (Math.abs(matrix[i][i]) < 1e-12) continue;
        for (let r = 0; r < size; r += 1) {
          if (r === i) continue;
          const factor = matrix[r][i] / matrix[i][i];
          for (let c = i; c <= size; c += 1) matrix[r][c] -= factor * matrix[i][c];
        }
      }
      q.forEach((_, index) => {
        const step = Math.abs(matrix[index][index]) < 1e-12 ? 0 : matrix[index][size] / matrix[index][index];
        q[index] = Math.min(upper[index], Math.max(lower[index], q[index] + Math.max(-0.3, Math.min(0.3, step))));
      });
    }
    // Put the model back where the animation has it; the caller eases toward the answer.
    joints.forEach((joint) => joint.link.quaternion.setFromAxisAngle(joint.axis, joint.now));
    return Object.fromEntries(ARM_JOINTS.filter((name) => arm.joints[name]).map((name, index) => [name, q[index]]));
  };
}

// Reuse the station renderer. Wrist cameras move with the URDF boards,
// including the wrist roll, so the jaws occlude the scene as they close.
function createSimulationCameras(views, layout, renderer, scene, arms) {
  const { eye, target, up, width, height, fovY } = overviewCamera(layout.model);
  const overview = new T.PerspectiveCamera(fovY, width / height, 0.012, 4);
  overview.position.fromArray(eye).multiplyScalar(0.001);
  overview.up.fromArray(up);
  overview.lookAt(new T.Vector3().fromArray(target).multiplyScalar(0.001));
  const cameras = [];
  function add(canvas, camera, w, h) {
    canvas.width = w;
    canvas.height = h;
    cameras.push({ canvas, camera, ctx: canvas.getContext("2d") });
  }
  add(views.mid, overview, width, height);
  for (const side of ["left", "right"]) {
    const board = arms[side].cameraBoard;
    if (!board || !views[side]) continue; // keep the JPEG fallback for other URDFs
    const wrist = new T.PerspectiveCamera(wristFovY, 4 / 3, 0.002, 4);
    // The front of the board housing is 16.05 mm along its local +Z axis.
    wrist.position.z = 0.0161;
    // Aim slightly below the board normal and towards the moving finger.
    wrist.rotation.set(Math.PI - 0.10, -0.13, 0);
    board.add(wrist);
    add(views[side], wrist, 512, 384);
  }
  const source = renderer.domElement;
  let last = -Infinity;
  return () => {
    if (performance.now() - last < 55 || !arms.left.group.visible || !arms.right.group.visible) return false;
    last = performance.now();
    const ratio = renderer.getPixelRatio();
    for (const { canvas, camera, ctx } of cameras) {
      const { width, height } = canvas;
      const scale = Math.min(1, source.width / width, source.height / height);
      const w = Math.floor(width * scale), h = Math.floor(height * scale);
      renderer.setViewport(0, 0, w / ratio, h / ratio);
      renderer.render(scene, camera);
      ctx.fillStyle = "#ece8df";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(source, 0, source.height - h, w, h, 0, 0, width, height);
      canvas.hidden = false;
      if (canvas === views.mid) canvas.dispatchEvent(new Event("frame"));
    }
    renderer.setViewport(0, 0, source.width / ratio, source.height / ratio);
    return true;
  };
}

/**
 * @param canvas  where to draw
 * @param note    an element for one line of status
 * @returns {Promise<{update(arms): void} | null>} null when there is nothing to draw (no three.js or model files).
 *   On real arms the view polls RUA by itself. In simulation, call update() with the simulated arms
 *   ({left: {pos: [mm], approach, gripper}, right: …}).
 */
export async function startArms3d(canvas, note, backend = "", views = null) {
  const info = await (await fetch(backend + "/api/arms/model")).json();
  if (!info.arms.left.urdf || !info.arms.right.urdf) {
    note.textContent = "The arm model files were not found on this computer (see the VIEW_ entries in .env.example).";
    return null;
  }
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(36, 1, 0.005, 8);
  camera.up.set(0, 0, 1);
  // Seen from behind the arms and a little to the right, the way the operator stands.
  camera.position.set(-0.47, -0.22, 0.55);
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0.16, 0.11, 0.105);
  controls.update();
  const sun = new T.DirectionalLight(0xfff6e9, 2.05);
  sun.position.set(-0.22, 0.76, 1.3);
  sun.target.position.set(0.16, 0.1, 0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1536, 1536);
  Object.assign(sun.shadow.camera, { near: 0.1, far: 3, left: -0.54, right: 0.54, top: 0.54, bottom: -0.54 });
  sun.shadow.normalBias = 0.00045;
  sun.shadow.bias = -0.00014;
  sun.shadow.intensity = 0.42;
  sun.shadow.radius = 4;
  const fill = new T.DirectionalLight(0xeaf4ff, 0.7);
  fill.position.set(-1, -2, 1);
  scene.add(sun, sun.target, fill, new T.HemisphereLight(0xfffcf8, 0xe1d8cb, 1.55));
  const table = new T.Mesh(new T.PlaneGeometry(1.2, 1.5), new T.MeshStandardMaterial({ color: 0xe9e6de }));
  table.position.set(0.2, 0.13, -0.0005);
  table.receiveShadow = true;
  const grid = new T.GridHelper(1.2, 24, 0xa9b7c4, 0xbac8cd);
  grid.material.transparent = true;
  grid.material.opacity = 0.24;
  grid.rotation.x = Math.PI / 2;
  grid.position.set(0.2, 0.13, 0);
  scene.add(table, grid);
  const props = info.scene && buildProps(info.scene);
  if (props) scene.add(props.group);

  let capture;
  let dirty = true;
  let cameraDirty = true;
  const draw = () => {
    dirty = true;
  };
  const arms = {};
  new ResizeObserver(() => {
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    draw();
  }).observe(canvas);
  controls.addEventListener("change", draw);
  (function frame() {
    for (const arm of Object.values(arms)) if (arm.step()) cameraDirty = dirty = true;
    if (dirty && props && !info.live) props.followGrip(arms);
    if (capture && cameraDirty && canvas.width > 0 && canvas.height > 0) {
      cameraDirty = !capture();
      dirty = true;
    }
    if (dirty && canvas.clientWidth) {
      dirty = false;
      renderer.render(scene, camera);
    }
    requestAnimationFrame(frame);
  })();

  note.textContent = "Loading the arm models…";
  const loader = new STLLoader();
  await Promise.all(
    ["left", "right"].map(async (side) => {
      const arm = await buildArm(backend + info.arms[side].urdf, info.live ? COLORS[side] : 0xeee9dc, loader);
      const base = info.arms[side].base;
      if (base) arm.group.position.set(base[0] / 1000, base[1] / 1000, base[2] / 1000);
      arm.group.visible = false;
      scene.add(arm.group);
      arm.solve = makeSolver(arm);
      arms[side] = arm;
    }),
  );
  draw();

  if (!info.live) {
    if (views) capture = createSimulationCameras(views, info.scene, renderer, scene, arms);
    note.textContent = "";
    return {
      arms,
      focus(key) {
        const { model, sponge, wipes } = info.scene;
        const mid = (model.cleftStartY + model.cleftEndY) / 2;
        const prone = model.pose === "prone";
        const views = {
          station: [[165, 108, 108], [-625, -340, 324]],
          model: [[model.cleftX + (prone ? 0 : 42), mid, model.cleftZ * 0.84], prone ? [-95, -90, 365] : [-365, -148, 136]],
          supplies: [info.scene.wipeOnly ? [...wipes.supply, 20] : [(sponge.supply[0] + wipes.supply[0]) / 2, sponge.supply[1], 20], [-112, 174, 110]],
        };
        const [target, offset] = views[key];
        controls.target.fromArray(target).multiplyScalar(0.001);
        camera.position.fromArray(offset).multiplyScalar(0.001 * Math.max(1, 1.52 * canvas.clientHeight / (canvas.clientWidth || 1))).add(controls.target);
        controls.update();
        draw();
      },
      update(view, world) {
        cameraDirty = true;
        props?.update(world, view);
        for (const side of ["left", "right"]) {
          const now = view?.[side];
          const arm = arms[side];
          if (!now?.pos) continue;
          const angles = arm.solve(now.pos.map((value) => value / 1000), now.approach ?? [0, 0, -1]);
          const jaw = info.arms[side].gripper;
          if (jaw && typeof now.gripper === "number") angles.gripper = (1 - now.gripper) * jaw.closed + now.gripper * jaw.open;
          arm.pose(angles, !arm.group.visible);
          arm.group.visible = true;
        }
        draw();
      },
    };
  }

  const LABEL = { left: "Left arm", right: "Right arm" };
  const MODE = { holding: "holding", moving: "moving", disabled: "motors off", faulted: "fault", disconnected: "not connected", reconnected: "motors off" };
  async function poll() {
    let wait = 100;
    try {
      const state = await (await fetch(backend + "/api/arms/state", { cache: "no-store", signal: AbortSignal.timeout(1500) })).json();
      const lines = [];
      for (const side of ["left", "right"]) {
        const now = state.arms?.[side];
        const arm = arms[side];
        // Stale feedback keeps the last pose on screen, and the note says so, rather than showing a wrong one.
        if (now?.angles && (now.fresh || !arm.group.visible)) {
          arm.pose(now.angles, !arm.group.visible);
          arm.group.position.set(...now.base);
          arm.group.rotation.z = now.yaw;
          arm.group.visible = true;
          draw();
        }
        lines.push(`${LABEL[side]} ${now?.name ?? info.arms[side].name}: ${!now ? "not in RUA" : now.fresh ? `live · ${MODE[now.mode] ?? now.mode}` : "no fresh feedback (showing the last pose)"}`);
      }
      note.textContent = englishDetail(lines.join("  |  "));
      if (!Object.values(state.arms ?? {}).some((arm) => arm.fresh)) wait = 600;
    } catch {
      note.textContent = "Cannot read the arm state.";
      wait = 1000;
    }
    setTimeout(poll, document.hidden ? 1000 : wait);
  }
  poll();
  return { arms, update() {} };
}
