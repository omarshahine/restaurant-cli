import { expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
const state = vi.hoisted(() => ({ restrictedProc: false, beforeWrite: undefined as (() => void) | undefined }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
    const callback = state.beforeWrite;
    state.beforeWrite = undefined;
    callback?.();
    return fs.writeFileSync(...args);
  }, readlinkSync: (...args: Parameters<typeof fs.readlinkSync>) => {
    // These crash tests assume a matching procfs view; CI may hide PID 1 metadata.
    if (String(args[0]) === "/proc/1/ns/pid") return fs.readlinkSync("/proc/self/ns/pid");
    return fs.readlinkSync(...args);
  }, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    if (state.restrictedProc && String(args[0]) === "/proc/sys/kernel/random/boot_id") {
      throw Object.assign(new Error("unavailable"), { code: "EACCES" });
    }
    return fs.readFileSync(...args);
  } };
});
import { configPath, saveConfig, loadConfig, updateConfig, upsertProvider } from "../../src/core/config.js";

it.each([false, true])("preserves a live owner's lock across different time zones (restricted proc: %s)", async restrictedProc => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  state.restrictedProc = restrictedProc;
  if (restrictedProc) Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-timezone-")));
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    vi.stubEnv("TZ", "Pacific/Honolulu");
    const lock = `${configPath()}.lock`;
    let record = "";
    await updateConfig(config => {
      record = readFileSync(join(lock, readdirSync(lock)[0]!), "utf8");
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
    Object.defineProperty(process, "platform", platform);
    state.restrictedProc = false;
    clearTimeout(releaseTimer);
    vi.unstubAllEnvs();
  }
});

it("immediately recovers a fresh lock after the owner crashes", async () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-config-crash-"));
  const code = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const readlink = fs.readlinkSync;
    fs.readlinkSync = (...args) => readlink(args[0] === '/proc/1/ns/pid' ? '/proc/self/ns/pid' : args[0], args[1]);
    syncBuiltinESMExports();
    const { updateConfig } = await import('./src/core/config.ts');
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
    let metadata: Record<string, unknown> = {};
    await updateConfig(config => {
      metadata = JSON.parse(readFileSync(join(lock, readdirSync(lock)[0]!), "utf8"));
      return config;
    });
    delete metadata.createdAt;
    mkdirSync(lock, { recursive: true });
    const owner = join(lock, "owner-synthetic.json");
    writeFileSync(owner, JSON.stringify({ ...metadata, ...(timestamp ? { createdAt: 0 } : {}) }));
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
    let metadata: Record<string, unknown> = {};
    await updateConfig(config => {
      metadata = JSON.parse(readFileSync(join(lock, readdirSync(lock)[0]!), "utf8"));
      return config;
    });
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner-live.json"), JSON.stringify({ ...metadata, createdAt: 0 }));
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

it("fences a suspended writer after its final ownership check", async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-fence-")));
  try {
    await expect(updateConfig(config => {
      state.beforeWrite = () => {
        const lock = `${configPath()}.lock`;
        renameSync(lock, `${lock}.retired`);
        mkdirSync(lock);
        writeFileSync(join(lock, "owner-replacement.json"), "{}");
        saveConfig(upsertProvider(config, "beta", {}));
      };
      return upsertProvider(config, "alpha", {});
    })).rejects.toThrow("ownership was lost");
    expect(Object.keys(loadConfig().providers)).toEqual(["beta"]);
    expect(readdirSync(`${configPath()}.lock`)).toEqual(["owner-replacement.json"]);
  } finally { state.beforeWrite = undefined; vi.unstubAllEnvs(); }
});

it.each(["before write", "after write", "after rename"])("recovers a publication crash immediately (%s)", async phase => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-config-publish-crash-"));
  const code = `import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const readlink = fs.readlinkSync;
    fs.readlinkSync = (...args) => readlink(args[0] === '/proc/1/ns/pid' ? '/proc/self/ns/pid' : args[0], args[1]);
    const write = fs.writeFileSync;
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      rename(...args);
      if (${JSON.stringify(phase)} === "after rename" && String(args[1]).endsWith("config.yaml")) process.exit(17);
    };
    fs.writeFileSync = (...args) => {
      if (typeof args[0] === "number" && ${JSON.stringify(phase)} !== "after rename") {
        if (${JSON.stringify(phase)} === "after write") write(...args);
        process.exit(17);
      }
      return write(...args);
    };
    syncBuiltinESMExports();
    const { updateConfig } = await import("./src/core/config.ts");
    await updateConfig(config => config);`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, XDG_CONFIG_HOME: root }, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", status => status === 17 ? resolve() : reject(new Error(`Unexpected status ${status}`)));
  });
  vi.stubEnv("XDG_CONFIG_HOME", root);
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now += 1000);
  try {
    await updateConfig(config => upsertProvider(config, "alpha", {}));
    expect(loadConfig().providers).toHaveProperty("alpha");
  } finally { clock.mockRestore(); vi.unstubAllEnvs(); }
});

it("keeps acquisition metadata readable by previous-release JSON parsers", async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-legacy-reader-")));
  try {
    await updateConfig(config => {
      const lock = `${configPath()}.lock`;
      const owner = readdirSync(lock).find(entry => entry.endsWith(".json"))!;
      const record = JSON.parse(readFileSync(join(lock, owner), "utf8"));
      expect(record.pid).toBe(process.pid);
      return config;
    });
  } finally { vi.unstubAllEnvs(); }
});
