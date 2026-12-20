# Wet-wipe simulation

[Watch Dignity-Clean.mp4](Dignity-Clean.mp4) · [Download the original MP4](https://raw.githubusercontent.com/zyadan/OldGuys-Physical-AI-Hackathon/main/simulation-results/Dignity-Clean.mp4)

[![The right arm wiping the simulated fixture while the console shows the two wrist views and the overhead view](preview.jpg)](Dignity-Clean.mp4)

This 41-second screen recording shows the Care Console running the wet-wipe task in simulation. The operator types requests, the planner uses local rules and voice is off. All three camera views are simulated.

| Time | What to watch |
| --- | --- |
| 00:00 | The operator requests cleaning. The left arm places one wet wipe in the orange tray. |
| 00:12 | The right arm picks up the wipe, approaches the fixture and begins three round trips. |
| 00:24 | The operator types “Wait, it hurts.” The console pauses the routine and waits for permission to continue. |
| 00:30 | The operator confirms. The right arm resumes with the gentle setting. |
| 00:36 | The right arm drops the wipe into the blue bin. Both arms park. |

The console reports that the sequence finished and some simulated residue remains. This run demonstrates the interruption and recovery behavior. It does not measure physical contact force or establish cleaning effectiveness on hardware.

**Recording** · 1920 × 1080 · 30 fps · H.264 · No audio

[Run the simulation locally](../README.md#run-the-simulation)
