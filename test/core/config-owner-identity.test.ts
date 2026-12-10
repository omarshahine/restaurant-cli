import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ ticks: "100", namespace: "pid:[111]", namespaceUnavailable: false, unavailable: false, malformed: false, procReads: 0, procPid: process.pid, timeNamespace: "time:[111]" as string | null, procNamespace: undefined as string | undefined, procNamespaceDenied: false }));
vi.mock("node:child_process", () => ({ execFileSync: vi.fn(() => "original wall-clock start") }));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), hostname: () => "synthetic-local-host",
}));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    const path = String(args[0]);
    if (path.startsWith("/proc/")) {
      state.procReads++;
      if (state.unavailable) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      if (path === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111\n";
      // stat's command field may contain spaces and closing parentheses.
      return state.malformed && path !== "/proc/self/stat" ? "incomplete" : `${state.procPid} (synthetic ) worker) S ${Array(18).fill("0").join(" ")} ${state.ticks} 0`;
    }
    return fs.readFileSync(...args);
  }, readlinkSync: (...args: Parameters<typeof fs.readlinkSync>) => {
    if (String(args[0]) === "/proc/self/ns/pid") {
      if (state.namespaceUnavailable) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      return state.namespace;
    }
    if (String(args[0]) === "/proc/1/ns/pid" || String(args[0]) === `/proc/${process.pid}/ns/pid`) {
      if (state.procNamespaceDenied) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return state.procNamespace ?? state.namespace;
    }
    if (String(args[0]) === "/proc/self/ns/time") {
      if (state.timeNamespace === null) throw Object.assign(new Error("unsupported"), { code: "ENOENT" });
      return state.timeNamespace;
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
  Object.assign(state, { ticks: "100", namespace: "pid:[111]", namespaceUnavailable: false, unavailable: false, malformed: false, procReads: 0, procPid: process.pid, timeNamespace: "time:[111]", procNamespace: undefined, procNamespaceDenied: false });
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
  expect(record.hostname).toBe("synthetic-local-host");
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

it.each(["previous boot", "legacy", "missing at acquisition", "unavailable now", "foreign namespace", "missing timestamp", "future timestamp", "missing start ticks", "unreadable start ticks", "denied PID probe"])("recovers an unverifiable lock after %s", async metadata => {
  setup("linux");
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  if (metadata === "previous boot") {
    record.pidNamespace = "linux:22222222-2222-4222-8222-222222222222:pid:[111]";
  } else {
    // Five minutes is the recovery bound for unverifiable owner records.
    record.createdAt = Date.now() - 5 * 60_000 - 1;
    if (metadata === "legacy") delete record.pidNamespace;
    if (metadata === "missing at acquisition") record.pidNamespace = null;
    if (metadata === "unavailable now") state.namespaceUnavailable = true;
    if (metadata === "foreign namespace") state.namespace = "pid:[222]";
    if (metadata === "missing start ticks") delete record.processIdentity;
    if (metadata === "unreadable start ticks") state.malformed = true;
    if (metadata === "missing timestamp" || metadata === "future timestamp") {
      record.pidNamespace = null;
      if (metadata === "missing timestamp") delete record.createdAt;
      else record.createdAt = Date.now() + 86_400_000;
    }
  }
  writeFileSync(owner, JSON.stringify(record));
  if (metadata === "missing timestamp" || metadata === "future timestamp") utimesSync(owner, new Date(0), new Date(0));
  // Make the pre-fix acquisition timeout deterministic without waiting 10 seconds.
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now += 1000);
  const kill = vi.spyOn(process, "kill");
  if (metadata === "denied PID probe") kill.mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
  await updateConfig(config => upsertProvider(config, "alpha", {}));
  expect(loadConfig().providers).toHaveProperty("alpha");
  if (["missing start ticks", "unreadable start ticks", "denied PID probe"].includes(metadata)) expect(kill).toHaveBeenCalled();
  else expect(kill).not.toHaveBeenCalled();
});

it("preserves a verified live owner beyond the unverifiable lease bound", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  record.createdAt = 0;
  writeFileSync(owner, JSON.stringify(record));
  await expectLiveOwnerPreserved(lock);
});

it("recovers a dead PID in the verified namespace", async () => {
  setup("linux");
  await restoreLiveLock();
  vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  await updateConfig(config => upsertProvider(config, "alpha", {}));
  expect(loadConfig().providers).toHaveProperty("alpha");
});

it.each(["foreign", "unknown"])("preserves a fresh different-boot lock with %s host identity", async host => {
  setup("linux");
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  record.pidNamespace = "linux:22222222-2222-4222-8222-222222222222:pid:[111]";
  if (host === "foreign") record.hostname = "synthetic-remote-host";
  else delete record.hostname;
  writeFileSync(owner, JSON.stringify(record));
  await expectLiveOwnerPreserved(lock);
});

it("recovers a foreign-host lock only after its lease expires", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  record.hostname = "synthetic-remote-host";
  record.createdAt = Date.now() - 5 * 60_000 - 1;
  writeFileSync(owner, JSON.stringify(record));
  state.ticks = "200";
  const kill = vi.spyOn(process, "kill");
  await updateConfig(config => upsertProvider(config, "alpha", {}));
  expect(loadConfig().providers).toHaveProperty("alpha");
  expect(kill).not.toHaveBeenCalled();
});

it("preserves an owner when procfs exposes a different PID view", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  state.procPid = process.pid + 1;
  state.ticks = "200";
  const kill = vi.spyOn(process, "kill");
  await expectLiveOwnerPreserved(lock);
  expect(kill).toHaveBeenCalled();
});

it("preserves an owner across different time namespaces", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  state.timeNamespace = "time:[222]";
  state.ticks = "200";
  await expectLiveOwnerPreserved(lock);
});

it("preserves a live owner when procfs and caller namespace IDs differ despite equal PIDs", async () => {
  setup("linux");
  const lock = await restoreLiveLock();
  state.procNamespace = "pid:[999]";
  state.ticks = "200";
  const kill = vi.spyOn(process, "kill");
  await expectLiveOwnerPreserved(lock);
  expect(kill).toHaveBeenCalled();
});

it("preserves an aged live previous-release owner without time namespace support", async () => {
  setup("linux");
  state.timeNamespace = null;
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  delete record.timeNamespace;
  record.createdAt = 0;
  writeFileSync(owner, JSON.stringify(record));
  await expectLiveOwnerPreserved(lock);
});

it("recovers a dead owner when PID 1 namespace metadata is denied", async () => {
  setup("linux");
  state.procNamespaceDenied = true;
  await restoreLiveLock();
  vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  await updateConfig(config => upsertProvider(config, "alpha", {}));
  expect(loadConfig().providers).toHaveProperty("alpha");
});

it("preserves an aged live owner when owner namespace metadata is denied", async () => {
  setup("linux");
  state.procNamespaceDenied = true;
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  record.createdAt = 0;
  writeFileSync(owner, JSON.stringify(record));
  await expectLiveOwnerPreserved(lock);
});

it.each([false, true])("retains start ticks without time namespace support (legacy: %s)", async legacy => {
  setup("linux");
  state.timeNamespace = null;
  const lock = await restoreLiveLock();
  const owner = join(lock, "owner-synthetic.json");
  const record = JSON.parse(readFileSync(owner, "utf8"));
  if (legacy) delete record.timeNamespace;
  record.createdAt = 0;
  writeFileSync(owner, JSON.stringify(record));
  if (legacy) {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now += 1000);
    state.ticks = "200";
    await updateConfig(config => upsertProvider(config, "alpha", {}));
    expect(loadConfig().providers).toHaveProperty("alpha");
  } else await expectLiveOwnerPreserved(lock);
});

it.each([true, false])("uses the lease when only one side knows its time namespace (reader unknown: %s)", async readerUnknown => {
  setup("linux");
  state.timeNamespace = readerUnknown ? "time:[111]" : null;
  const lock = await restoreLiveLock();
  state.timeNamespace = readerUnknown ? null : "time:[111]";
  state.ticks = "200";
  await expectLiveOwnerPreserved(lock);
  const owner = join(lock, "owner-synthetic.json");
  // Recreate the same unverifiable owner with an expired lease.
  const retired = `${lock}.retired`;
  const record = JSON.parse(readFileSync(join(retired, "owner-synthetic.json"), "utf8"));
  record.createdAt = 0;
  mkdirSync(lock);
  writeFileSync(owner, JSON.stringify(record));
  await updateConfig(config => upsertProvider(config, "beta", {}));
  expect(loadConfig().providers).toHaveProperty("beta");
});
