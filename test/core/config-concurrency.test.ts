import { expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { configPath, loadConfig, updateConfig, upsertProvider } from "../../src/core/config.js";

it("recovers setup after the lock owner crashes", async () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-config-crash-"));
  const code = `import { updateConfig } from './src/core/config.ts';
    await updateConfig(() => { process.exit(17); });`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, XDG_CONFIG_HOME: root }, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", status => status === 17 ? resolve() : reject(new Error(`Unexpected status ${status}`)));
  });
  vi.stubEnv("XDG_CONFIG_HOME", root);
  try {
    await Promise.all([updateConfig(config => upsertProvider(config, "alpha", {})), updateConfig(config => upsertProvider(config, "beta", {}))]);
    expect(Object.keys(loadConfig().providers).sort()).toEqual(["alpha", "beta"]);
  } finally { vi.unstubAllEnvs(); }
});

it("recovers an old ownerless lock from an interrupted acquisition", async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-empty-")));
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    utimesSync(lock, new Date(0), new Date(0));
    await updateConfig(config => upsertProvider(config, "alpha", {}));
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { vi.unstubAllEnvs(); }
});

it("retains both setup patches across simultaneous processes", async () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-config-race-"));
  const worker = (id: string) => new Promise<void>((resolve, reject) => {
    const code = `import { updateConfig, upsertProvider, configPath } from './src/core/config.ts';
      import { readdirSync, utimesSync } from 'node:fs';
      import { join } from 'node:path';
      await updateConfig(config => {
        const lock = configPath() + '.lock';
        const owner = readdirSync(lock)[0];
        if (owner) utimesSync(join(lock, owner), new Date(0), new Date(0));
        utimesSync(lock, new Date(0), new Date(0));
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

// A live PID may belong to a different process after the original owner exits.
it.each([true, false])("recovers an expired lock with a live PID (timestamp: %s)", async timestamp => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-expired-")));
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    const owner = join(lock, "owner-synthetic.json");
    writeFileSync(owner, JSON.stringify({ pid: process.pid, ...(timestamp ? { createdAt: 0 } : {}) }));
    if (!timestamp) utimesSync(owner, new Date(0), new Date(0));
    await updateConfig(config => upsertProvider(config, "alpha", {}));
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { vi.unstubAllEnvs(); }
});
