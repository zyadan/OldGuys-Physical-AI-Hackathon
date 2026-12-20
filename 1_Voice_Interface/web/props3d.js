import * as T from "three";
import { furniture, stainAt, supplyParts, supplyPose, supplyTint } from "./workstation.js";

// Fine grain across every surface, including the vertical edges of the foam.
// Repeatable so a stationary sponge never flickers between frames.
function grain(strength) {
  let seed = 97;
  const bytes = new Uint8Array(128 * 128 * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const value = Math.min(255, 255 - strength * (seed / 4294967296) ** 2);
    bytes[i] = bytes[i + 1] = bytes[i + 2] = value;
    bytes[i + 3] = 255;
  }
  const map = new T.DataTexture(bytes, 128, 128, T.RGBAFormat);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.magFilter = T.LinearFilter;
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.needsUpdate = true;
  return map;
}

export function buildProps(scene) {
  const group = new T.Group();
  group.scale.setScalar(0.001);
  const supplies = new Map();
  const stain = new T.Color(0x91582f);
  let cast;
  function partMesh(part) {
    const geometry = new T.BufferGeometry();
    geometry.setAttribute("position", new T.Float32BufferAttribute(part.points.flat(), 3));
    geometry.setIndex(part.index);
    geometry.computeVertexNormals();
    const material = new T.MeshStandardMaterial({ color: part.color, side: T.DoubleSide, roughness: 0.51 });
    if (part.name === "cast") {
      const colors = new T.BufferAttribute(new Float32Array(part.points.length * 3), 3);
      for (let i = 0; i < colors.count; i++) material.color.toArray(colors.array, i * 3);
      geometry.setAttribute("color", colors);
      material.vertexColors = true;
      material.color.set(0xffffff);
      material.roughness = 0.39;
      cast = { part, colors, base: new T.Color(part.color) };
    } else if (part.name === "foam" || part.name === "scrub") {
      geometry.setAttribute("uv", new T.Float32BufferAttribute(part.points.flatMap(([x, y, z]) => [(x + z * 0.6) / 90, (y - z * 0.8) / 90]), 2));
      material.roughness = 0.96;
      material.map = material.bumpMap = grain(part.name === "scrub" ? 185 : 68);
      material.bumpScale = part.name === "scrub" ? 0.0018 : 0.00065;
    } else if (part.name === "tissue") {
      material.roughness = 1;
      // Diffuse fill keeps the folded material white, even in the jaws' shadow.
      material.emissive.setScalar(0.22);
    }
    const mesh = new T.Mesh(geometry, material);
    mesh.name = part.name;
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  }
  for (const part of furniture(scene)) group.add(partMesh(part));
  const items = [
    ...scene.wipeOnly ? [] : [{ id: "sponge", kind: "sponge", in: "supply", pos: scene.sponge.supply }],
    ...Array.from({ length: scene.wipes.count }, (_, i) => ({
      id: "wipe" + (i + 1), kind: "wipe", pos: [scene.wipes.supply[0] + i * scene.wipes.spacing, scene.wipes.supply[1]],
    })),
  ];
  for (const item of items) {
    const prop = new T.Group();
    prop.add(...supplyParts(scene, item.kind).map(partMesh));
    supplies.set(item.id, { prop, base: prop.children[0].material.color.clone() });
    group.add(prop);
  }
  let lastSoil, heldWipe;
  function update(world, arms) {
    const objects = world?.objects ?? items;
    heldWipe = null;
    for (const obj of objects) {
      const entry = supplies.get(obj.id);
      if (!entry) continue;
      const { prop, base } = entry;
      const { position, pitch, yaw = 0 } = supplyPose(scene, obj, arms, objects);
      prop.position.fromArray(position);
      prop.rotation.set(0, -pitch, yaw);
      prop.scale.x = 1;
      prop.children[0].material.color.copy(base).lerp(stain, supplyTint(obj));
      if (obj.kind === "wipe" && obj.heldBy) heldWipe = { prop, side: obj.heldBy };
    }
    const soil = world?.soil;
    if (!soil || soil.every((value, i) => value === lastSoil?.[i])) return;
    lastSoil = soil;
    const color = new T.Color();
    cast.part.points.forEach((p, i) => {
      color.copy(cast.base).lerp(stain, stainAt(scene.model, p, soil));
      cast.colors.setXYZ(i, color.r, color.g, color.b);
    });
    cast.colors.needsUpdate = true;
  }
  // Use the interpolated tool frame for a grasped wipe. The simulated contact
  // point remains in world coordinates and is independent of the display.
  const faceTool = new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), Math.PI);
  function followGrip(arms) {
    if (!heldWipe) return;
    const { prop, side } = heldWipe;
    const tip = arms[side].tip;
    tip.getWorldPosition(prop.position).multiplyScalar(1000);
    tip.getWorldQuaternion(prop.quaternion).multiply(faceTool);
    prop.translateZ(-scene.wipes.reach);
    // Tool origins are not jaw midpoints. At the wipe hold openings the
    // stock left pads lie at X = 0 and 14.6 mm, the right pads at -5 and
    // 11.9 mm. Compress the folds across the jaws and centre their waist.
    prop.scale.x = side === "left" ? 0.72 : 0.8;
    prop.translateX(side === "left" ? 6.4 : 2.4);
  }
  update();
  return { group, update, followGrip };
}
