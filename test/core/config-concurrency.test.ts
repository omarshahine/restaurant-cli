import { expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { configPath, saveConfig, loadConfig, updateConfig, upsertProvider } from "../../src/core/config.js";

function processStartForFixture(): string | undefined {
  try {
    return execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], {
      encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

it("preserves a live owner's lock across different time zones", async context => {
  if (!processStartForFixture()) { context.skip(); return; }
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-timezone-")));
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    vi.stubEnv("TZ", "Pacific/Honolulu");
    const lock = `${configPath()}.lock`;
    let record = "";
    await updateConfig(config => {
      record = readFileSync(join(lock, readdirSync(lock)[0]!), "utf8");
      expect(JSON.parse(record).processStart).toBeTruthy();
      return config;
    });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner-synthetic.json"), record);
    vi.stubEnv("TZ", "Asia/Tokyo");
    let released = false;
    releaseTimer = setTimeout(() => {
      renameSync(lock, `${lock}.retired`);
      released = true;
    }, 200);
    await updateConfig(config => {
      expect(released).toBe(true);
      return upsertProvider(config, "alpha", {});
    });
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally {
    clearTimeout(releaseTimer);
    vi.unstubAllEnvs();
  }
});

it.for(["reused", "live", "unavailable"])("checks process lifetime conservatively (%s)", async (identity, context) => {
  const reused = identity === "reused";
  // The unavailable case must work even on hosts with no ps executable.
  const processStart = identity === "unavailable" ? "synthetic process lifetime" : processStartForFixture();
  if (!processStart) { context.skip(); return; }
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-identity-")));
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner-synthetic.json"), JSON.stringify({
      pid: process.pid, createdAt: Date.now(), processStart: reused ? "previous process lifetime" : processStart,
    }));
    if (identity === "unavailable") vi.stubEnv("PATH", "");
    let released = false;
    if (!reused) releaseTimer = setTimeout(() => {
      renameSync(lock, `${lock}.retired`);
      released = true;
    }, 200);
    await updateConfig(config => {
      expect(released).toBe(!reused);
      return upsertProvider(config, "alpha", {});
    });
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally {
    clearTimeout(releaseTimer);
    vi.unstubAllEnvs();
  }
});

it("immediately recovers a fresh lock after the owner crashes", async () => {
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
    const lock = `${configPath()}.lock`;
    const owner = join(lock, readdirSync(lock)[0]!);
    const record = JSON.parse(readFileSync(owner, "utf8"));
    expect(Date.now() - record.createdAt).toBeLessThan(10_000);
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

it.each([true, false])("recovers an expired lock with a dead PID (timestamp: %s)", async timestamp => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-expired-")));
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    const owner = join(lock, "owner-synthetic.json");
    writeFileSync(owner, JSON.stringify({ pid: process.pid, ...(timestamp ? { createdAt: 0 } : {}) }));
    if (!timestamp) utimesSync(owner, new Date(0), new Date(0));
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    try { await updateConfig(config => upsertProvider(config, "alpha", {})); }
    finally { kill.mockRestore(); }
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { vi.unstubAllEnvs(); }
});

it("waits for an expired live owner instead of stealing its lock", async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-live-")));
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner-live.json"), JSON.stringify({ pid: process.pid, createdAt: 0 }));
    let released = false;
    const release = new Promise<void>(resolve => setTimeout(() => {
      renameSync(lock, `${lock}.retired`);
      released = true;
      resolve();
    }, 80));
    await Promise.all([release, updateConfig(config => {
      expect(released).toBe(true);
      return upsertProvider(config, "alpha", {});
    })]);
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { vi.unstubAllEnvs(); }
});

it("refuses a stale write and leaves a replacement owner intact", async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-token-")));
  try {
    await expect(updateConfig(config => {
      const lock = `${configPath()}.lock`;
      renameSync(lock, `${lock}.retired`);
      mkdirSync(lock);
      writeFileSync(join(lock, "owner-replacement.json"), JSON.stringify({ pid: process.pid }));
      saveConfig(upsertProvider(config, "beta", {}));
      return upsertProvider(config, "alpha", {});
    })).rejects.toThrow("ownership was lost");
    expect(Object.keys(loadConfig().providers)).toEqual(["beta"]);
    expect(readdirSync(`${configPath()}.lock`)).toEqual(["owner-replacement.json"]);
  } finally { vi.unstubAllEnvs(); }
});

it.each([true, false])("recovers an invalid-PID owner using %s timestamp metadata", async timestamp => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-invalid-")));
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    const owner = join(lock, "owner-invalid.json");
    writeFileSync(owner, JSON.stringify({ pid: 0, ...(timestamp ? { createdAt: 0 } : {}) }));
    if (!timestamp) utimesSync(owner, new Date(0), new Date(0));
    await updateConfig(config => upsertProvider(config, "alpha", {}));
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { vi.unstubAllEnvs(); }
});

it("recovers an invalid-PID lock with a corrupt future timestamp by file age", async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-future-")));
  try {
    const lock = `${configPath()}.lock`;
    mkdirSync(lock, { recursive: true });
    const owner = join(lock, "owner-invalid.json");
    writeFileSync(owner, JSON.stringify({ pid: 0, createdAt: Date.now() + 86_400_000 }));
    utimesSync(owner, new Date(0), new Date(0));
    await updateConfig(config => upsertProvider(config, "alpha", {}));
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { vi.unstubAllEnvs(); }
});
