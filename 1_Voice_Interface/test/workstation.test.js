import assert from "node:assert/strict";
import { test } from "node:test";
import jpeg from "jpeg-js";
import { loadScene, World } from "../server/harness/world.js";
import { StandInRobot } from "../server/harness/standin.js";
import { renderCameras } from "../server/harness/render.js";
import { furniture, overviewCamera, stainAt, supplyParts, supplyPose } from "../web/workstation.js";

function bounds(part, axis) {
  const values = part.points.map((p) => p[axis]);
  return [Math.min(...values), Math.max(...values)];
}

for (const side of ["left", "right"]) {
  test(side + " wrist shows moving fingers and the wipe stays white after contact", () => {
    const scene = { ...loadScene("config/scene.json"), wipeOnly: true };
    const world = new World(scene);
    const robot = new StandInRobot({ scene, world });
    const arms = robot.armsView();
    const frame = () => renderCameras(scene, world, arms);
    const active = arms[side];
    if (side === "right") {
      active.pos = world.cleft.point(world.cleft.contact(scene.wipes.reach), world.cleft.midY);
      active.approach = world.cleft.n;
    }
    const open = frame()[side];
    active.gripper = scene.wipes.holdOpening;
    const closed = frame()[side];
    assert.notEqual(closed, open, "finger movement must be visible even with no object");
    const wipe = world.objects[0];
    world.attach(side, wipe);
    world.onArms(arms);
    wipe.load = 0;
    const fresh = frame();
    assert.notEqual(fresh[side], closed, "the fingers must leave the wipe visible");
    const { data, width, height } = jpeg.decode(Buffer.from(fresh[side], "base64"));
    let white = 0;
    for (let y = height / 3; y < 2 * height / 3; y++) {
      for (let x = width / 3; x < 2 * width / 3; x++) {
        const i = 4 * (y * width + x);
        if (Math.min(data[i], data[i + 1], data[i + 2]) > 235) white++;
      }
    }
    assert.ok(white > 300, "the centre of the frame should show white tissue");
    wipe.load = 1;
    assert.deepEqual(frame(), fresh, "soil load should not recolor the wipe in any view");
    assert.equal(wipe.load, 1, "rendering must preserve the simulated soil load");
  });
}

for (const file of ["config/scene.json", "config/scene_prone.json"]) {
  test(file + " · parallel trays, continuous groove, D405 centred on contact", () => {
    const scene = loadScene(file);
    const world = new World(scene);
    const models = furniture(scene);
    assert.equal(scene.tray.size[1], scene.wasteBox.size[1]);
    for (const box of [scene.tray, scene.wasteBox]) {
      const shape = models.find((p) => p.name === box.color);
      assert.ok(box.size[0] > box.size[1]);
      box.center.forEach((c, i) => assert.deepEqual(bounds(shape, i), [c - box.size[i] / 2, c + box.size[i] / 2]));
      world.attach("left", world.objects[0]);
      assert.equal(world.release("left", [...box.center, 110]).in, box === scene.tray ? "tray" : "wasteBox");
    }
    const g = world.cleft;
    const profile = models.find((p) => p.name === "cast");
    const seam = profile.points.filter((p) => p[g.prone ? 0 : 2] === g.line && p[1] >= g.endY && p[1] <= g.startY);
    assert.ok(seam.length >= 20);
    for (const p of seam) assert.ok(Math.abs(g.coordOf(p) - g.surface) < 20);
    const camera = overviewCamera(scene.model);
    assert.deepEqual(camera.target, g.point(g.surface, g.midY));
    assert.ok(stainAt(scene.model, camera.target, world.soil) > 0);
    assert.equal(stainAt(scene.model, camera.target, world.soil.map(() => 0)), 0);
    const robot = new StandInRobot({ scene, world });
    const mid = jpeg.decode(Buffer.from(robot.frames().mid, "base64"));
    assert.deepEqual([mid.width, mid.height], [640, 480]);
    const [r, gr, b] = mid.data.slice((240 * 640 + 320) * 4);
    assert.ok(r > gr && gr > b && r - b > 30, "the centre pixel should see the fixture");
  });
}

test("the foam and scrub layers move together and present the yellow face at contact", () => {
  const scene = loadScene("config/scene.json");
  const world = new World(scene);
  const [foam, scrub] = supplyParts(scene, "sponge");
  assert.deepEqual(bounds(foam, 1), [-17, 17]);
  assert.deepEqual(bounds(scrub, 1), [-17, 17]);
  assert.equal(bounds(foam, 2)[1], bounds(scrub, 2)[0]);
  const [tissue] = supplyParts(scene, "wipe");
  assert.ok(bounds(tissue, 2)[1] > scene.wipes.top);
  const { midY, n, contact, point } = world.cleft;
  world.attach("right", world.objects[0]);
  const arms = { right: { pos: point(contact(scene.sponge.reach), midY), approach: n } };
  world.onArms(arms);
  const pose = supplyPose(scene, world.objects[0], arms, world.objects);
  assert.equal(pose.pitch, Math.PI / 2);
  assert.deepEqual(pose.position, point(scene.model.cleftX, midY));
});
