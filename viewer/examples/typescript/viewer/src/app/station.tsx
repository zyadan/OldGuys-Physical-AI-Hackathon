import { useQuery } from "@tanstack/react-query";
import {
  CableIcon,
  CameraOffIcon,
  Move3DIcon,
  PlugIcon,
  UnplugIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button.js";
import {
  arms,
  members,
  roles,
  type Selection,
  type StationStatus,
  stationStatus,
} from "../../shared/station.js";
import {
  type CameraRoomState,
  CameraView,
} from "../features/cameras/live-cameras.js";
import { observeLayout } from "../layout.js";
import { cameraName, readWrists, rememberWrists } from "./camera-names.js";
import "./station.css";

export function useStation() {
  return useQuery({
    queryKey: ["station"],
    queryFn: async () => {
      const res = await fetch("/api/station", { cache: "no-store" });
      if (!res.ok) throw new Error("Station status unavailable.");
      const data = stationStatus.nullable().parse(await res.json());
      if (data) observeLayout(data.revision);
      return data;
    },
    refetchInterval: (q) => (q.state.data === null ? false : 2000),
    retry: false,
  });
}
async function update(route: string, data: unknown) {
  const res = await fetch(`/api/station/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok)
    throw new Error((await res.json()).detail ?? "Station request failed.");
}
const labels = { ze: "Left · ze", hi: "Right · hi", both: "Both arms" };
const cameras = {
  left_wrist: "Left wrist",
  overview: "D405",
  right_wrist: "Right wrist",
};
const choices = ["ze", "both", "hi"] as const;
type Props = { info: StationStatus; refresh: () => void };
export function StationPanel({
  info,
  refresh,
  blocked,
  sidebar,
}: { blocked: boolean; sidebar: HTMLElement | null } & Props) {
  const { simulation, parked, spacing, detected, active, revision } = info;
  const [selection, select] = useState<Selection>(
    active.length === 1 ? (active[0] ?? "both") : "both",
  );
  const [value, setValue] = useState(spacing === null ? "" : String(spacing));
  const [editing, edit] = useState(spacing === null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const missing = members(selection).filter((a) => !detected.includes(a));
  const needMeasure = selection !== "hi" && (spacing === null || editing);
  const readyToPark = active.every(
    (a) => info.fresh.includes(a) && info.modes[a] === "disabled",
  );
  const disabled =
    blocked ||
    pending ||
    (parked ? missing.length > 0 || needMeasure : !readyToPark);
  const mm = Number(value);
  async function commit(action: "connect" | "park" | "measure") {
    setPending(true);
    setError("");
    try {
      await update("layout", {
        selection,
        revision,
        action,
        spacing: action === "measure" ? mm : spacing,
        confirmed: true,
      });
      if (action === "measure") {
        edit(false);
        refresh();
      } else location.reload();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      refresh();
    } finally {
      setPending(false);
    }
  }
  const connectLabel =
    selection === "both"
      ? "Connect both arms"
      : selection === "hi"
        ? "Connect right arm"
        : "Connect left arm";
  const connectButton = (
    <Button
      disabled={disabled}
      onClick={() => void commit(parked ? "connect" : "park")}
    >
      {parked ? <PlugIcon /> : <UnplugIcon />}
      {pending ? "Updating…" : parked ? connectLabel : "Disconnect"}
    </Button>
  );
  return (
    <section className="station" aria-label="SO-101 controller">
      <div className="station-main">
        <div className="station-title">
          <CableIcon size={20} />
          <div>
            <h2>SO-101 controller</h2>
            <div>
              RUA 0.2.7 · {simulation ? "Simulation" : "Hardware"} ·{" "}
              {parked ? "Parked" : info.phase}
            </div>
          </div>
        </div>
        <fieldset className="station-switch" aria-label="Installed arms">
          {choices.map((key) => (
            <button
              type="button"
              key={key}
              aria-pressed={selection === key}
              disabled={!parked || pending}
              onClick={() => {
                select(key);
                setError("");
              }}
            >
              {labels[key]}
            </button>
          ))}
        </fieldset>
        {connectButton}
        {parked &&
          sidebar &&
          createPortal(
            <div className="station-side">
              <label>
                Arms to connect
                <select
                  aria-label="Arms to connect"
                  disabled={pending}
                  value={selection}
                  onChange={(event) => {
                    select(event.target.value as Selection);
                    setError("");
                  }}
                >
                  {choices.map((key) => (
                    <option key={key} value={key}>
                      {labels[key]}
                    </option>
                  ))}
                </select>
              </label>
              {connectButton}
              {needMeasure ? (
                <span>Save the base spacing in Workspace.</span>
              ) : missing.length > 0 ? (
                <span>Waiting for {missing.join(" and ")} USB.</span>
              ) : null}
            </div>,
            sidebar,
          )}
      </div>
      <div className="station-info">
        {arms.map((a) => {
          const fresh = info.fresh.includes(a);
          return (
            <span className="station-arm" key={a} data-fresh={fresh}>
              <i />
              {labels[a]} ·{" "}
              {fresh
                ? info.modes[a]
                : active.includes(a)
                  ? "Awaiting feedback"
                  : detected.includes(a)
                    ? "Detected"
                    : "USB offline"}
            </span>
          );
        })}
        <span>
          {parked
            ? selection === "both"
              ? "Connect first, then enable each arm separately."
              : "Keep both connected if they share the work area."
            : "Disable all arms and end the session to switch."}
        </span>
      </div>
      <div className="station-frame">
        <div className="station-origin">
          <Move3DIcon size={19} />
          <strong>World frame</strong> <span>hi at (0, 0, 0) mm</span>
        </div>
        {editing && parked ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void commit("measure");
            }}
          >
            <label>
              Base spacing{" "}
              <input
                type="number"
                inputMode="decimal"
                min="0.1"
                step="any"
                required
                placeholder="—"
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </label>
            <span>mm</span>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={pending || !Number.isFinite(mm) || mm <= 0}
            >
              Save measurement
            </Button>
            {spacing !== null && (
              <button
                type="button"
                onClick={() => {
                  edit(false);
                  setValue(String(spacing));
                }}
              >
                Cancel
              </button>
            )}
          </form>
        ) : (
          <>
            <span>
              {spacing === null
                ? "ze not registered"
                : `ze at (0, +${spacing}, 0) mm`}
            </span>
            {parked && (
              <button
                type="button"
                onClick={() => {
                  setValue(String(spacing ?? ""));
                  edit(true);
                }}
              >
                Edit spacing
              </button>
            )}
          </>
        )}
        <details>
          <summary>How to measure</summary>
          <p>
            Align the two bases at the same height, facing the same way. Measure
            between the centers of the first rotation axes, not the housing
            edges. Enter the measured distance in millimeters. Recheck whenever
            a mount moves.
          </p>
          <p>
            +X forward · +Y left toward ze · +Z up · yaw 0°. Disconnect to edit.
            The D405 image needs its own extrinsics for 3D targets.
          </p>
        </details>
      </div>
      {needMeasure && parked && (
        <p className="station-note">
          Save the measured center distance to use ze in hi’s world frame.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function StationCameras({
  info,
  refresh,
  room,
}: { room: CameraRoomState } & Props) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const data = info.cameras;
  const saved = readWrists();
  useEffect(() => {
    if (data && !info.simulation) rememberWrists(data.selection);
  }, [data, info.simulation]);
  async function change(role: string, index: string) {
    setBusy(true);
    setError("");
    try {
      await update("camera", { role, index });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="station-cameras" aria-labelledby="workspace-cameras">
      <div className="station-heading">
        <h2
          id="workspace-cameras"
          className="workspace-jump-target"
          tabIndex={-1}
        >
          Cameras
        </h2>
        <span>
          {!data && !info.simulation
            ? "Camera service offline"
            : "Check each gripper after reconnecting · Hover for USB ID"}
        </span>
      </div>
      <div className="station-grid">
        {roles.map((role, i) => {
          const name = cameras[role];
          const current = data?.selection[role] ?? "";
          const feed = room.feeds.find((f) => f.name === role);
          const options = Object.entries(data?.devices ?? {}).filter(
            ([, label]) =>
              role === "overview"
                ? /realsense.*405/i.test(label)
                : !/realsense/i.test(label),
          );
          return (
            <article className="station-camera" key={role}>
              <header>
                <h3>{name}</h3>
                <span>{["ze", "Overview", "hi"][i]}</span>
              </header>
              {feed ? (
                <CameraView feed={feed} showLabel={false} />
              ) : current ? (
                <CameraView
                  key={current}
                  feed={{ name: role, kind: "local" }}
                  stationPreview
                  showLabel={false}
                />
              ) : (
                <div className="camera-picture station-empty">
                  <CameraOffIcon size={22} />
                  <span>
                    {options.length ? "Select camera" : "Waiting for camera"}
                  </span>
                </div>
              )}
              <select
                aria-label={`${name} source`}
                title={current || undefined}
                value={current}
                disabled={!data || busy || !options.length}
                onChange={(e) => void change(role, e.target.value)}
              >
                <option value="">
                  {role === "overview"
                    ? "Auto · RealSense D405"
                    : "Select USB camera"}
                </option>
                {options.map(([id]) => (
                  <option
                    value={id}
                    title={id}
                    key={id}
                    disabled={
                      current !== id &&
                      Object.values(data?.selection ?? {}).includes(id)
                    }
                  >
                    {cameraName(
                      id,
                      data?.selection ?? {},
                      saved,
                      options.map(([item]) => item),
                      role === "overview",
                    )}
                  </option>
                ))}
              </select>
            </article>
          );
        })}
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
