// Gets a Hebbian RUA station ready at start-up, so nobody has to click through the RUA viewer first
// (RUA_AUTO_ENABLE=1). In order:
//   1. wait for the RUA server and find the robot that holds both arms
//   2. reconnect the motor controller if it is offline
//   3. re-select cameras whose picture has stopped (the station's camera preview service)
//   4. switch the motors of both arms on
// It never clears a fault and never sends a move. Everything it could not do comes back in `problems`.
//
// Reconnecting the controller and switching motors on are things the viewer asks a person to confirm, because an
// arm that is not resting on something can drop or twitch. With RUA_AUTO_ENABLE=1 that confirmation is given once,
// by whoever starts the app: have both arms resting or supported before starting.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(fetchImpl, url, init = {}, timeoutMs = 4000) {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} from ${url}${typeof body === "string" && body ? `: ${body.slice(0, 200)}` : body?.detail ? `: ${body.detail}` : ""}`), { status: response.status, body });
  return body;
}

async function until(check, { timeoutMs, everyMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(everyMs);
  }
}

/** The robot on this server that has both arms (or the one RUA_ROBOT names). */
function pickRobot(robots, cfg) {
  const wanted = [cfg.ruaArms.left, cfg.ruaArms.right];
  if (cfg.ruaRobot) return robots.find((robot) => robot.id === cfg.ruaRobot || robot.alias === cfg.ruaRobot) ?? null;
  return robots.find((robot) => wanted.every((name) => robot.arms?.some((arm) => arm.name === name))) ?? robots[0] ?? null;
}

async function prepareCameras(cfg, log, problems, fetchImpl) {
  const base = cfg.ruaPreviewUrl;
  const wanted = Object.values(cfg.ruaCameras).filter(Boolean);
  if (!base || !wanted.length) return;
  let data;
  try {
    data = await getJson(fetchImpl, `${base}/devices`);
  } catch {
    log(`The camera preview service ${base} is not answering; skipping the camera check`);
    return;
  }
  const live = async (role) => {
    try {
      const response = await fetchImpl(`${base}/preview/${role}`, { signal: AbortSignal.timeout(3000) });
      await response.arrayBuffer();
      return response.ok;
    } catch {
      return false;
    }
  };
  const isDepthCamera = (label) => /realsense/i.test(label ?? "");
  for (const role of wanted) {
    if (await live(role)) continue;
    const devices = data.devices ?? {};
    const selection = data.selection ?? {};
    const taken = new Set(Object.entries(selection).filter(([other]) => other !== role).map(([, id]) => id));
    const overview = role === cfg.ruaCameras.mid;
    // Which device: the one already assigned to this role, else the one named in .env, else the only one left.
    let index = selection[role] in devices ? selection[role] : null;
    index ??= cfg.ruaCameraDevices?.[role] in devices ? cfg.ruaCameraDevices[role] : null;
    if (!index) {
      const free = Object.keys(devices).filter((id) => !taken.has(id) && isDepthCamera(devices[id]) === overview);
      if (free.length === 1) [index] = free;
    }
    if (!index) {
      problems.push(`Camera ${role} has no picture and its device cannot be told. Pick it once in the dropdown at ${base}/ or set RUA_CAM_DEVICES in .env`);
      continue;
    }
    try {
      // The service only accepts this call from its own page, so it is sent the way that page sends it.
      await getJson(fetchImpl, `${base}/video`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ role, index }) });
    } catch (error) {
      problems.push(`Re-selecting camera ${role} failed: ${error.message}`);
      continue;
    }
    if (await until(() => live(role), { timeoutMs: 12000 })) log(`Camera ${role} reopened (device ${index})`);
    else problems.push(`Camera ${role} still has no picture after re-selecting it; check its USB connection`);
    data = await getJson(fetchImpl, `${base}/devices`).catch(() => data);
  }
}

/**
 * The wrist cameras on the team's station stop now and then (a USB hiccup is enough) and stay stopped until
 * someone picks them again on the preview page. The app calls this every so often to do that picking.
 */
export async function reviveCameras(cfg, log = () => {}, { fetchImpl = fetch } = {}) {
  const problems = [];
  await prepareCameras(cfg, log, problems, fetchImpl);
  return problems;
}

/**
 * Switch both arms' motors off. The arms go limp where they are, so this is for a fault (a servo running hot,
 * an arm pushing against something) or for the end of a session, with the arms resting or held by hand.
 * @returns {Promise<{ok: boolean, problems: string[]}>}
 */
export async function releaseArms(cfg, log = () => {}, { fetchImpl = fetch, sdk = null, immediately = false } = {}) {
  const problems = [];
  let connection;
  try {
    const headers = cfg.ruaToken ? { Authorization: `Bearer ${cfg.ruaToken}` } : {};
    const robot = pickRobot(await getJson(fetchImpl, `${cfg.ruaUrl}/v1/robots`, { headers }, 3000), cfg);
    if (!robot) throw new Error("no robot with both arms on the RUA server");
    const api = sdk ?? (await import("hebbian-rua"));
    connection = await api.connectRobot(cfg.ruaUrl, { robot: robot.id, ...(cfg.ruaToken ? { bearerToken: cfg.ruaToken } : {}) });
    if (!(await connection.isConnectedToRobot?.())) await connection.connectToRobot({ client: "Dignity setup" });
    for (const name of [cfg.ruaArms.right, cfg.ruaArms.left]) {
      try {
        // RUA first takes the arm back to the pose it was switched on in, then cuts torque. When the arm cannot
        // get there it refuses and keeps the arm powered. "immediately" cuts torque where the arm is: it falls
        // unless someone holds it.
        const result = await connection.arm(name).disable(immediately ? { immediately: true } : undefined);
        if (result?.status === "refused") problems.push(`${name} is still powered: ${result.detail ?? result.reason ?? "RUA refused"}`);
        else log(`${name} motors off${immediately ? " (cut where it was)" : ""}`);
      } catch (error) {
        problems.push(`Could not switch ${name} off: ${error?.message ?? error}`);
      }
    }
  } catch (error) {
    problems.push(`Could not reach RUA to switch the motors off: ${error?.message ?? error}`);
  } finally {
    await connection?.disconnectFromRobot?.().catch(() => {});
    await connection?.close?.();
  }
  return { ok: problems.length === 0, problems };
}

/**
 * @param cfg  the app's config (ruaUrl, ruaRobot, ruaToken, ruaArms, ruaCameras, ruaPreviewUrl)
 * @param log  (text) => void, progress lines for the event log
 * @returns {Promise<{ok: boolean, problems: string[]}>}
 */
export async function prepareRobot(cfg, log = () => {}, { fetchImpl = fetch, sdk = null, serverWaitMs = 60000, settleMs = 8000 } = {}) {
  const problems = [];
  const done = () => ({ ok: problems.length === 0, problems });
  const headers = cfg.ruaToken ? { Authorization: `Bearer ${cfg.ruaToken}` } : {};

  // 1. The server and the robot.
  const robots = await until(() => getJson(fetchImpl, `${cfg.ruaUrl}/v1/robots`, { headers }), { timeoutMs: serverWaitMs, everyMs: 1500 });
  if (!robots) {
    problems.push(`The RUA server ${cfg.ruaUrl} did not answer within ${Math.round(serverWaitMs / 1000)} s. Start the station first (./so101/rua027.sh station start in the repo root)`);
    return done();
  }
  const robot = pickRobot(robots, cfg);
  if (!robot) {
    problems.push(`No robot on the RUA server has both ${cfg.ruaArms.left} and ${cfg.ruaArms.right}`);
    return done();
  }
  const robotUrl = `${cfg.ruaUrl}/v1/robots/${robot.id}`;

  // 2. The motor controller.
  const controller = () => getJson(fetchImpl, `${robotUrl}/controller`, { headers });
  let status = await controller().catch((error) => ({ phase: "unknown", detail: error.message }));
  if (!["online", "unmanaged"].includes(status.phase)) {
    log(`The controller is ${status.phase}; reconnecting`);
    try {
      await getJson(fetchImpl, `${robotUrl}/controller/reconnect`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ supported: true }) }, 30000);
    } catch (error) {
      status = { phase: "failed", detail: error.message };
    }
    status = (await until(async () => ((await controller()).phase === "online" ? { phase: "online" } : null), { timeoutMs: 25000, everyMs: 1000 })) ?? (await controller().catch(() => status));
    if (status.phase === "online") log("Controller reconnected");
    else {
      problems.push(`The controller did not reconnect (${status.phase}): ${JSON.stringify(status).slice(0, 300)}. Check both arms' power and USB`);
      return done();
    }
  }

  // 3. Cameras.
  await prepareCameras(cfg, log, problems, fetchImpl);
  const wantedCameras = Object.values(cfg.ruaCameras).filter(Boolean);
  if (wantedCameras.length) {
    const missing = async () => {
      const list = await getJson(fetchImpl, `${cfg.ruaUrl}/v1/robots`, { headers });
      const cameras = list.find((item) => item.id === robot.id)?.cameras ?? [];
      return wantedCameras.filter((name) => !cameras.some((camera) => camera.name === name && camera.available));
    };
    const settled = await until(async () => ((await missing()).length === 0 ? true : null), { timeoutMs: 20000, everyMs: 1000 });
    if (!settled) problems.push(`RUA has no picture yet from: ${(await missing().catch(() => wantedCameras)).join(", ")}`);
  }

  // 4. Motors on.
  const api = sdk ?? (await import("hebbian-rua"));
  const options = { robot: robot.id, ...(cfg.ruaToken ? { bearerToken: cfg.ruaToken } : {}) };
  let connection;
  try {
    connection = await api.connectRobot(cfg.ruaUrl, options);
    const arms = async () => ((await connection.state())?.arms ?? []).filter((arm) => [cfg.ruaArms.left, cfg.ruaArms.right].includes(arm.arm));
    // Right after a controller reconnect the arms still read "faulted: no feedback yet" for a moment.
    const now = (await until(async () => {
      const list = await arms();
      return list.length && list.every((arm) => !(arm.mode === "faulted" && /no feedback/i.test(String(arm.fault ?? "")))) ? list : null;
    }, { timeoutMs: settleMs })) ?? (await arms());
    for (const name of [cfg.ruaArms.left, cfg.ruaArms.right]) if (!now.some((arm) => arm.arm === name)) problems.push(`RUA has no arm named ${name}`);
    const toEnable = now.filter((arm) => arm.mode === "disabled" || arm.mode === "reconnected");
    for (const arm of now) {
      if (arm.mode === "faulted") problems.push(`${arm.arm} is faulted${arm.fault ? ` (${typeof arm.fault === "string" ? arm.fault : JSON.stringify(arm.fault).slice(0, 160)})` : ""}. The program never clears a fault by itself: check the arm, then clear it in the RUA viewer`);
      else if (arm.mode === "disconnected") problems.push(`${arm.arm} is not connected; check its power and USB`);
    }
    if (toEnable.length) {
      await connection.connectToRobot({ client: "Dignity setup", record: false });
      for (const arm of toEnable) {
        try {
          await connection.arm(arm.arm).enable();
          log(`${arm.arm} motors on`);
        } catch (error) {
          problems.push(`Could not switch ${arm.arm} on: ${error?.message ?? error}`);
        }
      }
      const holding = await until(async () => ((await arms()).every((arm) => ["holding", "moving"].includes(arm.mode)) ? true : null), { timeoutMs: 10000 });
      if (!holding && !problems.length) problems.push(`Unexpected arm state after switching on: ${(await arms()).map((arm) => `${arm.arm}=${arm.mode}`).join(", ")}`);
    }
    // An arm switched on in a pose RUA's own model reads as touching itself holds, but refuses every move, and
    // stays that way for as long as it is in that pose. Only a person can end it, so say exactly how.
    for (const arm of await arms()) {
      const trip = tripText(arm);
      if (trip) problems.push(`${arm.arm} is powered but will not move: RUA's protection is on (${trip}). It was switched on in that pose. Click "Motors off", lift its gripper a few centimetres away from its own base by hand, then click Connect again`);
    }
    if (!problems.length) log(`Arms ready: ${(await arms()).map((arm) => `${arm.arm}=${arm.mode}`).join(", ")}${wantedCameras.length ? `; cameras ${wantedCameras.join(", ")}` : ""}`);
  } catch (error) {
    problems.push(`Could not connect to RUA: ${error?.message ?? error}`);
  } finally {
    connection?.close?.();
  }
  return done();
}

/** RUA's latched protection on an arm ("active_trip"), as a short text, or null. */
function tripText(arm) {
  const trip = arm?.active_trip;
  return typeof trip === "string" ? trip : trip ? JSON.stringify(trip).slice(0, 200) : null;
}

/**
 * What the page's connection panel shows: the server, the controller, both arms and the three cameras, read
 * fresh from RUA. Reads only.
 */
export async function robotStatus(cfg, { fetchImpl = fetch } = {}) {
  const out = { server: false, controller: null, readiness: null, arms: [], cameras: [], clients: [] };
  const headers = cfg.ruaToken ? { Authorization: `Bearer ${cfg.ruaToken}` } : {};
  let robot;
  try {
    robot = pickRobot(await getJson(fetchImpl, `${cfg.ruaUrl}/v1/robots`, { headers }, 2500), cfg);
  } catch {
    return out;
  }
  out.server = true;
  if (!robot) return out;
  out.readiness = robot.readiness ?? null;
  const robotUrl = `${cfg.ruaUrl}/v1/robots/${robot.id}`;
  const [controller, state, session] = await Promise.all(["controller", "state", "session"].map((part) => getJson(fetchImpl, `${robotUrl}/${part}`, { headers }, 2500).catch(() => null)));
  out.controller = controller?.phase ?? null;
  out.clients = (session?.clients ?? []).map((client) => client.client).filter(Boolean);
  for (const side of ["left", "right"]) {
    const name = cfg.ruaArms[side];
    const arm = state?.arms?.find((item) => item.arm === name);
    const position = arm?.tool?.position ?? arm?.tool?.position_meters ?? null;
    out.arms.push({
      side,
      name,
      mode: arm?.mode ?? "missing",
      fault: typeof arm?.fault === "string" ? arm.fault : arm?.fault ? JSON.stringify(arm.fault).slice(0, 200) : null,
      trip: tripText(arm),
      gripper: typeof arm?.gripper_opening === "number" ? arm.gripper_opening : null,
      toolMm: Array.isArray(position) ? position.map((value) => Math.round(value * 1000)) : null,
      jointsDeg: Array.isArray(arm?.measured_joints) ? arm.measured_joints.map((value) => Math.round((value * 1800) / Math.PI) / 10) : null,
    });
  }
  for (const slot of ["left", "mid", "right"]) {
    const name = cfg.ruaCameras[slot];
    out.cameras.push({ slot, name: name || null, available: Boolean(name && robot.cameras?.some((camera) => camera.name === name && camera.available)) });
  }
  return out;
}

/**
 * Joint angles of both arms for the page's live 3D view, straight from RUA's state. `grippers` gives each side's
 * closed and open jaw angle, because RUA reports the jaw as an opening from 0 to 1.
 */
export async function armsState(cfg, grippers = {}, { fetchImpl = fetch } = {}) {
  const headers = cfg.ruaToken ? { Authorization: `Bearer ${cfg.ruaToken}` } : {};
  armsState.robotUrl ??= {};
  let robotUrl = armsState.robotUrl[cfg.ruaUrl];
  if (!robotUrl) {
    const robot = pickRobot(await getJson(fetchImpl, `${cfg.ruaUrl}/v1/robots`, { headers }, 1500), cfg);
    if (!robot) throw new Error("no robot");
    robotUrl = armsState.robotUrl[cfg.ruaUrl] = `${cfg.ruaUrl}/v1/robots/${robot.id}`;
  }
  let state;
  try {
    state = await getJson(fetchImpl, `${robotUrl}/state`, { headers }, 1500);
  } catch (error) {
    delete armsState.robotUrl[cfg.ruaUrl]; // the server may have been restarted with another robot id
    throw error;
  }
  const names = state.joint_names ?? [];
  const out = {};
  for (const side of ["left", "right"]) {
    const arm = state.arms?.find((item) => item.arm === cfg.ruaArms[side]);
    if (!arm) continue;
    const angles = Object.fromEntries(names.map((name, index) => [name, arm.measured_joints?.[index] ?? 0]));
    const jaw = grippers[side];
    if (jaw && typeof arm.gripper_opening === "number") angles.gripper = (1 - arm.gripper_opening) * jaw.closed + arm.gripper_opening * jaw.open;
    const sampled = arm.sampled_unix_nano ? Number(BigInt(arm.sampled_unix_nano) / 1000000n) : null;
    out[side] = {
      name: arm.arm,
      mode: arm.mode,
      fresh: sampled !== null && Math.abs(Date.now() - sampled) < 1500,
      angles,
      base: arm.base_pose?.position_meters ?? [0, 0, 0],
      yaw: arm.base_pose?.yaw_radians ?? 0,
      toolMm: Array.isArray(arm.tool?.position) ? arm.tool.position.map((value) => Math.round(value * 1000)) : null,
    };
  }
  return out;
}
