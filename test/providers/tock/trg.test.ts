import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mock.spawn }));
vi.mock("node:fs", () => ({ existsSync: () => true }));
import { trgAvailabilityCheck, trgAvailabilityMultiDay, trgRestaurantsList } from "../../../src/providers/tock/trg.js";
let child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };
beforeEach(() => {
  child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  mock.spawn.mockReturnValue(child);
});
afterEach(() => vi.useRealTimers());
async function reply(call: Promise<unknown>, value: unknown) {
  child.stdout.write(JSON.stringify(value)); child.emit("close", 0);
  return call;
}
it.each([null, {}, { available: "false" }, { available: true, network: "tock", venue: "venue" }, { available: true, bookable_times: [null] }, { available: true, network: "tock", venue: "venue", bookable_times: ["invalid"] }])("rejects malformed availability %j", async raw => {
  await expect(reply(trgAvailabilityCheck("venue", "2035-01-01", 2), raw)).rejects.toMatchObject({ name: "ProviderError", provider: "tock" });
});
it.each([null, { results: [{}] }, { results: [null] }])("rejects malformed search %j", async raw => {
  await expect(reply(trgRestaurantsList("venue"), raw)).rejects.toMatchObject({ name: "ProviderError" });
});
it("rejects malformed multi-day rows", async () => {
  await expect(reply(trgAvailabilityMultiDay("venue", "2035-01-01", 1, 2), { results: [{ date: "2035-01-01", result: {} }] })).rejects.toMatchObject({ name: "ProviderError" });
});
it("preserves empty search results", async () => {
  await expect(reply(trgRestaurantsList("venue"), { results: [] })).resolves.toMatchObject({ results: [] });
});
it("preserves empty availability", async () => {
  await expect(reply(trgAvailabilityCheck("venue", "2035-01-01", 2), { available: false, network: "tock", venue: "venue" })).resolves.toMatchObject({ available: false });
});
it("preserves valid local and offset slot timestamps", async () => {
  const raw = { available: true, network: "tock", venue: "venue", bookable_times: ["2035-01-01T19:00", "2035-01-01T19:00:00Z", "2035-01-01T19:00-0500"] };
  await expect(reply(trgAvailabilityCheck("venue", "2035-01-01", 2), raw)).resolves.toEqual(raw);
});
it("decodes UTF-8 across chunks", async () => {
  const call = trgRestaurantsList("venue");
  const bytes = Buffer.from(JSON.stringify({ results: [{ id: "venue", slug: "venue", network: "tock", name: "Café" }] }));
  const split = bytes.indexOf(Buffer.from("é")) + 1;
  child.stdout.write(bytes.subarray(0, split)); child.stdout.write(bytes.subarray(split)); child.emit("close", 0);
  expect(await call).toMatchObject({ results: [{ name: "Café" }] });
});
it("forces termination after a timeout and clears timers on close", async () => {
  vi.useFakeTimers();
  const call = trgRestaurantsList("venue");
  const rejected = expect(call).rejects.toThrow(/timeout/);
  await vi.advanceTimersByTimeAsync(60_000);
  await rejected;
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  child.emit("close", null);
  expect(vi.getTimerCount()).toBe(0);
});
