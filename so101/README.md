# SO-101 hardware station

The simulation in the [main guide](../README.md) works independently of this station. The hardware tools target macOS and a supervised tabletop experiment with a printed fixture.

## Local setup

1. Install the console packages and prepare the models as described in the main guide. The hardware build additionally uses zsh, uv, Rust 1.100.1, Clang, Swift, pnpm, LiveKit Server and FFmpeg. Run `./so101/rua027/build.sh` from the project root. It checks out the pinned RUA v0.2.7 release under the ignored `hardware-local/` directory, builds its services and installs the [Viewer sources](../viewer/).
2. Run `./so101/prepare_registration.sh` for the isolated SO-101 registration CLI. This helper uses the v0.1.14 registration format. Robot control and the station Viewer use v0.2.7. With controllers released and the arms supported, use `./so101_single.sh discover` to check saved registrations. Each arm needs its own measured joint calibration and matching gripper variant.
3. Export `ZE_SERIAL` and `HI_SERIAL` in the shell. Copy [pair.toml](pair.toml) to `hardware-local/pair.toml` and replace both placeholders with the corresponding serials. The left arm has stock jaws and a wrist camera. The right arm has the soft-gripper camera assembly. Keep a local copy of each verified registration's `calibration.json` under `so101/arms/<serial>/`. The station compares those files with the adapter registry before launch.
4. Run `python3 -m dual.registered_pair --station` and `./so101/rua027.sh station check`. Resolve all identity and calibration mismatches before starting a controller. Do not reuse joint offsets across devices.
5. With both arms supported, motors off and the workspace clear, use `./so101/rua027.sh station start` from Terminal. Open [Workspace](http://127.0.0.1:18997/viewer/#workspace). The station starts parked. Select the required arms and set the measured base spacing. Check each camera by covering its lens in turn.

## Console connection

Set `ROBOT=rua` in the console's local `.env`, supply an OpenAI key, and keep `RUA_AUTO_ENABLE=0`. The real backend requires the model planner. Run `node scripts/rua_check.mjs --preview` from the console folder to inspect observations and preview reach. This is a preflight check, not validation of a trajectory. Verify the table height, rest poses, gripper limits, reach and clearance on the actual rig. Keep a physical stop accessible.

The [camera guide](rua027/STEREO.md) explains the separate calibration required for point triangulation. The calibration utility includes an independent right-arm profile named `ran`. Never substitute its extrinsics or servo offsets for `hi`.

## Single-arm wrist recording

For a standalone `ze` Viewer on port 18993 and a controller on 18991, use a session folder containing `viewer.pid` and `server-live.pid` for those running services. The camera must already publish a JPEG stream named `wrist`. Start the recorder from the project root with Python and FFmpeg available.

```sh
python3 -m dual.record_ze_wrist "$SESSION_DIR" --viewer-dir hardware-local/rua-0.2.7/source/dist/viewer
```

Refresh the single-arm Viewer. **Record wrist** or **Shift + R** starts and stops manual capture. A queued recording waits for an available frame. Automatic clips follow task activity and manual movement with a three-second tail. The recorder writes silent MP4 video under `recordings/ze-wrist/` and sends no motion commands. Stop manual recording before closing the services.
