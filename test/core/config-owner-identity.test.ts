import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ ticks: "100", namespace: "pid:[111]", namespaceUnavailable: false, unavailable: false, malformed: false, procReads: 0 }));
vi.mock("node:child_process", () => ({ execFileSync: vi.fn(() => "original wall-clock start") }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    const path = String(args[0]);
    if (path.startsWith("/proc/")) {
      state.procReads++;
      if (state.unavailable) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      if (path === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111\n";
      // stat's command field may contain spaces and closing parentheses.
      return state.malformed ? "incomplete" : `${process.pid} (synthetic ) worker) S ${Array(18).fill("0").join(" ")} ${state.ticks} 0`;
    }
    return fs.readFileSync(...args);
  }, readlinkSync: (...args: Parameters<typeof fs.readlinkSync>) => {
    if (String(args[0]) === "/proc/self/ns/pid") {
      if (state.namespaceUnavailable) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      return state.namespace;
    }
    return fs.readlinkSync(...args);
  } };
});
import { configPath, loadConfig, updateConfig, upsertProvider } from "../../src/core/config.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  vi.mocked(execFileSync).mockReset().mockReturnValue("original wall-clock start");
  vi.restoreAllMocks();
  Object.assign(state, { ticks: "100", namespace: "pid:[111]", namespaceUnavailable: false, unavailable: false, malformed: false, procReads: 0 });
});

function setup(os: string): void {
  Object.defineProperty(process, "platform", { ...platform, value: os });
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "restaurant-config-owner-")));
}

async function restoreLiveLock(): Promise<string> {
  const lock = `${configPath()}.lock`;
  let record = "";
  await updateConfig(config => {
    record = readFileSync(join(lock, readdirSync(lock)[0]!), "utf8");
    return config;
  });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner-synthetic.json"), record);
  return lock;
}

async function expectLiveOwnerPreserved(lock: string): Promise<void> {
  let released = false;
  const timer = setTimeout(() => {
    renameSync(lock, `${lock}.retired`);
    released = true;
  }, 100);
  try {
    await updateConfig(config => {
      expect(released).toBe(true);
      return upsertProvider(config, "alpha", {});
    });
  } finally { clearTimeout(timer); }
  expect(loadConfig().providers).toHaveProperty("alpha");
}

it.each(["win32", "darwin", "linux", "freebsd"])("never executes an identity probe on %s", async os => {
  setup(os);
  await updateConfig(config => config);
  expect(execFileSync).not.toHaveBeenCalled();
  if (os !== "linux") expect(state.procReads).toBe(0);
});

it("preserves a live Linux owner when its wall-clock start representation changes", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  vi.mocked(execFileSync).mockReturnValue("start after wall-clock adjustment");
  await expectLiveOwnerPreserved(lock);
});

it("recovers a reused Linux PID using start ticks", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  const record = JSON.parse(readFileSync(join(lock, "owner-synthetic.json"), "utf8"));
  expect(record.processIdentity).toBe("linux:11111111-1111-4111-8111-111111111111:100");
  expect(record.pidNamespace).toBe("linux:11111111-1111-4111-8111-111111111111:pid:[111]");
  state.ticks = "200";
  await updateConfig(config => upsertProvider(config, "alpha", {}));
  expect(loadConfig().providers).toHaveProperty("alpha");
});

it.each(["unavailable", "malformed"])("preserves a live Linux owner with %s metadata", async metadata => {
  setup("linux");
  const lock = await restoreLiveLock();
  state.unavailable = metadata === "unavailable";
  state.malformed = metadata === "malformed";
  await expectLiveOwnerPreserved(lock);
});

it("preserves a legacy wall-clock identity instead of comparing it to start ticks", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  writeFileSync(join(lock, "owner-synthetic.json"), JSON.stringify({
    pid: process.pid, createdAt: Date.now(), processStart: "original wall-clock start",
  }));
  vi.mocked(execFileSync).mockReturnValue("start after wall-clock adjustment");
  await expectLiveOwnerPreserved(lock);
});

it.each([true, false])("preserves a different namespace's lock (local PID exists: %s)", async localPidExists => {
  setup("linux");
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  record.pidNamespace = "linux:11111111-1111-4111-8111-111111111111:pid:[111]";
  writeFileSync(owner, JSON.stringify(record));
  state.namespace = "pid:[222]";
  state.ticks = "200";
  const kill = vi.spyOn(process, "kill");
  if (!localPidExists) kill.mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  await expectLiveOwnerPreserved(lock);
  expect(kill).not.toHaveBeenCalled();
});

it.each(["unavailable now", "unavailable at acquisition", "legacy"])("preserves an owner without a verified PID namespace (%s)", async metadata => {
  setup("linux");
  state.namespaceUnavailable = metadata === "unavailable at acquisition";
  const lock = await restoreLiveLock();
  if (metadata === "legacy") {
    const owner = join(lock, "owner-synthetic.json");
    const record = JSON.parse(readFileSync(owner, "utf8"));
    delete record.pidNamespace;
    writeFileSync(owner, JSON.stringify(record));
  } else state.namespaceUnavailable = true;
  state.ticks = "200";
  const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  await expectLiveOwnerPreserved(lock);
  expect(kill).not.toHaveBeenCalled();
});

it("preserves a lock from a different boot with the same namespace inode", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  record.pidNamespace = "linux:22222222-2222-4222-8222-222222222222:pid:[111]";
  writeFileSync(owner, JSON.stringify(record));
  const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  await expectLiveOwnerPreserved(lock);
  expect(kill).not.toHaveBeenCalled();
});

it("recovers a dead PID in the verified namespace", async () => {
  setup("linux");
  await restoreLiveLock();
  vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  await updateConfig(config => upsertProvider(config, "alpha", {}));
  expect(loadConfig().providers).toHaveProperty("alpha");
});
