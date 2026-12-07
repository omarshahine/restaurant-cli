import { expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { loadConfig } from "../../src/core/config.js";

it("retains both setup patches across simultaneous processes", async () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-config-race-"));
  const worker = (id: string) => new Promise<void>((resolve, reject) => {
    const code = `import { updateConfig, upsertProvider } from './src/core/config.ts';
      await updateConfig(config => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        return upsertProvider(config, '${id}', { region: 'synthetic' });
      });`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, XDG_CONFIG_HOME: root }, stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    child.stderr.on("data", chunk => { error += chunk; });
    child.on("error", reject);
    child.on("close", status => status === 0 ? resolve() : reject(new Error(error)));
  });
  await Promise.all([worker("alpha"), worker("beta")]);
  vi.stubEnv("XDG_CONFIG_HOME", root);
  try { expect(Object.keys(loadConfig().providers).sort()).toEqual(["alpha", "beta"]); }
  finally { vi.unstubAllEnvs(); }
});
