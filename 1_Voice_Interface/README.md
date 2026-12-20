# Care Console

## Local controls

Run `npm ci` in this folder and `python3 prepare_models.py` from the repository root. Then run `npm start` here. Without configuration, the server uses the local simulator and a rule-based planner. Choose **Start cleaning** or type a request. The three views show the grippers and work surface. Switch to the 3D view to inspect the arm positions.

Set `VOICE=off` for a text-only session. Set `BRAIN=fake` to force local rules. The default simulation runs a wet-wipe routine with a side-lying fixture. For the face-down layout, set `SCENE=config/scene_prone.json` before starting the server.

## Voice and planning

Copy `.env.example` to `.env` and add your own OpenAI API key locally. Set `VOICE=on` and use **Connect voice** for microphone input. In **Planner**, select an available model and reasoning effort while idle. End voice before switching planners. Choose **Use local rules** to return to offline planning in simulation. Voice and model calls can incur charges. When enabled, these services may receive speech, commands and camera frames.

The English console accepts typed interruptions. Stop phrases are configured in [stop_words.json](config/stop_words.json). The operator must retain direct access to the hardware stop.

## Scene and task files

The files in [config](config/) define the fixture, supply positions, trays, home angles and stroke geometry. The [brief generator](scripts/print_prompt_v4.mjs) combines these values with [procedure templates](../cleaning_task_prompt_v4.md). The reference coordinates in the templates are replaced during generation.

```sh
node scripts/print_prompt_v4.mjs --check
```

Omit `--check` to regenerate the two full briefs after a scene edit. The [simulation brief](../2_RUA_Prompt/viewer_prompt_v4_wipe_only_en.txt) is maintained separately. Physical setup and per-device calibration are described in the [station guide](../so101/README.md).

## Tests

`npm test` runs the Node test suite. Several tests bind temporary loopback ports. These tests use local fixtures or simulated backends. They require no hardware credentials.
