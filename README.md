# Dignity AI

**Team OldGuys** · [Physical AI Hackathon by Hebbian Robotics & OpenAI](https://luma.com/8lkh4gy4) · Singapore

Dignity AI is a voice-controlled care robotics prototype. Two SO-101 arms share a workstation. One supplies a clean pad, the other wipes a 3D-printed fixture and discards the pad. An operator can interrupt the routine mid-stroke, change the instructions and resume.

The experiment uses a printed model and simulated soil. It is intended for supervised bench testing only. Never run this routine on a person.

## Main demo

**[Watch Dignity AI on YouTube · A care robot that asks before it touches](https://www.youtube.com/watch?v=aTa7b7t9HdM)**

<a href="https://www.youtube.com/watch?v=aTa7b7t9HdM"><img src="https://i.ytimg.com/vi/aTa7b7t9HdM/maxresdefault.jpg" alt="Watch the Dignity AI main demo on YouTube" width="800"></a>

## Simulation results

[Watch the 41-second simulation on YouTube](https://www.youtube.com/watch?v=TefLzLDxch4) · [Timeline and outcome](simulation-results/)

<a href="https://www.youtube.com/watch?v=TefLzLDxch4"><img src="simulation-results/preview.jpg" alt="Watch the simulated wet-wipe pass with three camera views" width="400"></a>

At [0:23](https://www.youtube.com/watch?v=TefLzLDxch4&t=23s), the operator selects **Wait, it hurts**. The right arm pulls back and waits. At [0:29](https://www.youtube.com/watch?v=TefLzLDxch4&t=29s), the operator selects **Continue**. The arm resumes with a gentler setting, discards the wipe and parks. This simulation uses the local rules planner with voice off.

## Contributors

<table>
  <tr>
    <td align="center" width="164">
      <a href="https://github.com/AlexanderZ3">
        <img src="https://avatars.githubusercontent.com/u/29619650?v=4&amp;s=128" width="64" height="64" alt="@AlexanderZ3"><br>
        <strong>Zhang ZeZhong</strong>
      </a>
    </td>
    <td align="center" width="164">
      <a href="https://github.com/ar-mine">
        <img src="https://avatars.githubusercontent.com/u/34872534?v=4&amp;s=128" width="64" height="64" alt="@ar-mine"><br>
        <strong>ar-mine</strong>
      </a>
    </td>
    <td align="center" width="164">
      <a href="https://github.com/zhangyiran0000-wq">
        <img src="https://avatars.githubusercontent.com/u/242020927?v=4&amp;s=128" width="64" height="64" alt="@zhangyiran0000-wq"><br>
        <strong>YYR</strong>
      </a>
    </td>
  </tr>
</table>

## Run the simulation

Use Node.js 22.6 or newer, npm and Python 3.11 or newer. From a fresh checkout, run the following commands.

```sh
npm ci --prefix 1_Voice_Interface
python3 prepare_models.py
cd 1_Voice_Interface
ROBOT=mock BRAIN=fake VOICE=off npm start
```

Open the [Care Console](http://localhost:8787/?mode=sim) and select **Start cleaning**. The first install downloads the JavaScript packages and verifies the SO-101 model files. The local rules demonstration needs no API key, microphone or physical robot. If port 8787 is busy, add `PORT=8788` to the launch command and open that port instead.

1. Watch the left gripper transfer a wet wipe to the orange tray.
2. Watch the right gripper pick it up and make three round trips along the groove. Try typing **Stop** mid-stroke, then **Continue**.
3. The right arm releases the wipe into the blue bin. Both arms park. Use **Reset scene** for another attempt.

The default simulation isolates the wet-wipe sequence. The full hardware brief adds a sponge pass before the wet wipe. A completed sequence does not establish that all residue was removed.

## At the workstation

| Component | Role |
| --- | --- |
| Left arm · `ze` | Moves fresh supplies to the transfer tray |
| Right arm · `hi` | Picks up the pad, wipes the fixture and discards the pad |
| Left wrist · D405 · right wrist | Show pickup, contact and disposal from three viewpoints |
| OpenAI voice and planner | Interpret spoken requests and choose the next job from the task and observations |
| Hebbian RUA 0.2.7 | Provides robot state, camera observations and job execution |

The example frame starts at the right base. X points forward, Y left and Z up. The left base sits 292 mm along positive Y. Measure your station before using the example scenes. Base spacing alone cannot calibrate the cameras.

## Explore the project

- [Console setup](1_Voice_Interface/README.md) covers local simulation, voice, model selection and tests.
- [Control loop](1_Voice_Interface/SYSTEM.md) explains interruptions, progress tracking and how jobs reach the arms.
- [Task briefs](2_RUA_Prompt/) include the wet-wipe demonstration and the full side-lying and face-down procedures.
- [SO-101 station](so101/README.md) covers hardware registration, the Viewer and wrist video recording.
- [Viewer source](viewer/) contains the station, camera labels, model controls and stereo integration for the pinned RUA release.
- [Calibration](calib/) and [stereo geometry](skills/stereo_point/) contain the camera tools and offline tests.

## Verification

Run these commands from the repository root after installing the dependencies.

```sh
npm test --prefix 1_Voice_Interface
node 1_Voice_Interface/scripts/print_prompt_v4.mjs --check
ROBOT=mock BRAIN=fake VOICE=off node 1_Voice_Interface/scripts/drive_harness.mjs --brain fake --lang en --quiet --speed 40
```

The command-line demonstration uses the simulator. The test suite exercises interruption handling, gripper limits, job construction and isolation of simulated and physical sessions. It cannot validate physical contact, camera alignment or reach on a particular rig.

## Dependencies and attribution

The Viewer integration and model preparation utility use [Hebbian RUA](https://github.com/Hebbian-Robotics/rua/tree/v0.2.7) under its [MIT license](rua/LICENSE). See the [upstream notices](rua/THIRD_PARTY_NOTICES.md). The model preparation script retrieves the [SO-101 assets](https://github.com/Hebbian-Robotics/so101) using a pinned manifest and checksums. The model files and their notices stay local. The console uses Three.js, the OpenAI SDK and the Hebbian RUA SDK.
