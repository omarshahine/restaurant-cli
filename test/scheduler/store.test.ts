import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const state = vi.hoisted(() => ({ failWrite: false }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
    if (state.failWrite) {
      fs.writeFileSync(args[0], "partial");
      throw new Error("simulated disk failure");
    }
    return fs.writeFileSync(...args);
  } };
});
import { jobsFilePath, saveJobs, loadJobs } from "../../src/scheduler/store.js";
afterEach(() => { state.failWrite = false; vi.unstubAllEnvs(); });
it("keeps the previous complete queue if a write fails", () => {
  vi.stubEnv("XDG_STATE_HOME", mkdtempSync(join(tmpdir(), "restaurant-store-")));
  saveJobs([]);
  state.failWrite = true;
  expect(() => saveJobs([{ id: "job", command: "echo", providerId: "alpha", runAt: new Date() }])).toThrow("disk failure");
  expect(readFileSync(jobsFilePath(), "utf8")).toBe("[]");
  expect(loadJobs()).toEqual([]);
});
