import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { configPath, loadConfig } from "../../src/core/config.js";
import { parseReleaseAt } from "../../src/core/time.js";
import { jobsFilePath, loadJobs, saveJobs } from "../../src/scheduler/store.js";
import { selectProject, toCsv } from "../../src/cli/output.js";

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-sweep-"));
  vi.stubEnv("XDG_CONFIG_HOME", root);
  vi.stubEnv("XDG_STATE_HOME", root);
});
afterEach(() => vi.unstubAllEnvs());
it.each(["2035-02-29T10:00Z", "2035-04-31T10:00+0100"])("rejects impossible calendar date %s", value => {
  expect(() => parseReleaseAt(value)).toThrow();
});
it("preserves partial config defaults", () => {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), "defaults:\n  provider: tock\nscheduler: {}\nlogging: {}\n");
  expect(loadConfig()).toMatchObject({ defaults: { provider: "tock", partySize: 2 }, scheduler: { backend: "at" }, logging: { level: "info" } });
});
it.each(["defaults: []", "scheduler: null", "logging: false", "providers: []", "defaults: {partySize: null}", "logging: {level: []}", "providers: {alpha: null}"])("rejects malformed section %s", yaml => {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), yaml);
  expect(() => loadConfig()).toThrow(/config/i);
});
it.each(["{", "{}", '[{"id":"job"}]', '[{"id":"job","command":"echo","providerId":"alpha","runAt":"bad"}]'])("does not erase damaged jobs %s", raw => {
  mkdirSync(dirname(jobsFilePath()), { recursive: true });
  writeFileSync(jobsFilePath(), raw);
  expect(() => { const jobs = loadJobs(); saveJobs(jobs); }).toThrow();
  expect(readFileSync(jobsFilePath(), "utf8")).toBe(raw);
});
it("roundtrips valid jobs and missing queues", () => {
  expect(loadJobs()).toEqual([]);
  const jobs = [{ id: "job", command: "echo", providerId: "alpha", runAt: new Date("2035-01-01T00:00Z") }];
  saveJobs(jobs);
  expect(loadJobs()).toEqual(jobs);
});
it("renders projected dotted CSV keys and nested keys independently", () => {
  expect(toCsv(selectProject([{ venue: { name: "Example" } }], ["venue.name"]))).toBe("venue.name\nExample");
  expect(toCsv([{ "a.b": "literal", a: { b: "nested" } }])).toBe("a.b,a.b\nliteral,nested");
});
