// Get the RUA station ready without the viewer: controller online, cameras live, motors on.
// The app does the same by itself at start-up when RUA_AUTO_ENABLE=1; this runs it alone.
//
//   node scripts/rua_setup.mjs
//
// It switches motors on, so have both arms resting or supported. It never clears a fault and sends no move.
import { loadConfig } from "../server/config.js";
import { prepareRobot } from "../server/harness/rua_setup.js";

const cfg = loadConfig();
console.log(`RUA server ${cfg.ruaUrl}, arms ${cfg.ruaArms.left} / ${cfg.ruaArms.right}, cameras ${Object.values(cfg.ruaCameras).filter(Boolean).join(", ") || "(none set)"}`);
const report = await prepareRobot(cfg, (text) => console.log(`  ${text}`), { serverWaitMs: 15000 });
for (const problem of report.problems) console.log(`  FIX   ${problem}`);
console.log(report.ok ? "ready" : "not ready");
process.exit(report.ok ? 0 : 1);
