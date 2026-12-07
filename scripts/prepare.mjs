import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const require = createRequire(import.meta.url);
let hasBuilder = false;
try { require.resolve("tsup"); hasBuilder = true; } catch { /* Production installs use verified prebuilt files. */ }
const result = hasBuilder
  ? spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], { stdio: "inherit" })
  : spawnSync(process.execPath, ["scripts/build-integrity.mjs"], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
