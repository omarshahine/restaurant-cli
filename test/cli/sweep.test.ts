import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setTimeout as retryDelay } from "node:timers/promises";
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

const mocks = vi.hoisted(() => ({
  providers: [] as any[],
  schedule: vi.fn(), list: vi.fn(),
  config: { defaults: { provider: "alpha" }, providers: {} },
}));
vi.mock("../../src/providers/bootstrap.js", () => ({ buildRegistry: () => ({
  list: () => mocks.providers,
  tryGet: (id: string) => mocks.providers.find(p => p.id === id),
  get: (id: string) => { const p = mocks.providers.find(p => p.id === id); if (!p) throw new Error("Unknown provider"); return p; },
}) }));
vi.mock("../../src/core/config.js", () => ({ loadConfig: () => mocks.config, configPath: () => "config" }));
vi.mock("../../src/cli/credentials.js", () => ({ credentialsFor: () => ({}) }));
vi.mock("../../src/cli/prompts.js", () => ({ confirmTTY: async () => false }));
vi.mock("../../src/scheduler/at.js", () => ({ createAtScheduler: () => ({ schedule: mocks.schedule, list: mocks.list, healthCheck: async () => ({ ok: true }), logFilePath: () => "log" }) }));
import { ProviderError } from "../../src/core/errors.js";
import { bookCommand } from "../../src/cli/commands/book.js";
import { earliestCommand } from "../../src/cli/commands/earliest.js";
import { searchCommand } from "../../src/cli/commands/search.js";
import { snipeCommand } from "../../src/cli/commands/snipe.js";
import { doctorCommand } from "../../src/cli/commands/doctor.js";
import { createOpenClawEntry } from "../../src/integrations/openclaw/index.js";

const run = (cmd: any, args: Record<string, unknown>) => cmd.run({ args });
const args = { venue: "venue", date: "2035-01-01", time: "19:00", party: "2", provider: "alpha", json: true };
describe("follow-up command regressions", () => {
  let stdout: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.mocked(retryDelay).mockClear();
    mocks.providers = ["alpha", "beta"].map(id => ({ id, displayName: id,
      capabilities: { book: true, list: true, availability: true, search: true, snipe: true },
      book: vi.fn(async () => ({ ok: true })), listReservations: vi.fn(async () => []),
      getAvailability: vi.fn(async () => [{ time: "19:00", token: "slot" }]), searchVenues: vi.fn(async () => []),
      auth: { setupPrompts: () => [], validate: async () => ({ ok: true }) },
    }));
    stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    mocks.list.mockRejectedValue(new Error("metadata unavailable"));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = 0; });
  it("emits a structured declined booking", async () => {
    await run(bookCommand, args);
    expect(JSON.parse(stdout.mock.calls[0]![0] as string)).toMatchObject({ ok: false, aborted: true });
    expect(mocks.providers[0].book).not.toHaveBeenCalled();
  });
  it("stops idempotent booking on a failed lookup", async () => {
    mocks.providers[0].listReservations.mockRejectedValue(new ProviderError("lookup failed", "alpha", true));
    await expect(run(bookCommand, { ...args, yes: true, idempotent: true })).rejects.toThrow("lookup failed");
    expect(mocks.providers[0].book).not.toHaveBeenCalled();
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(3);
  });
  it("retries a transient duplicate lookup before booking once", async () => {
    mocks.providers[0].listReservations.mockRejectedValueOnce(new ProviderError("temporary failure", "alpha", true));
    await run(bookCommand, { ...args, yes: true, idempotent: true });
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(2);
    expect(mocks.providers[0].book).toHaveBeenCalledTimes(1);
  });
  it("returns a duplicate found after a transient lookup failure", async () => {
    mocks.providers[0].listReservations.mockRejectedValueOnce(new ProviderError("temporary failure", "alpha", true))
      .mockResolvedValueOnce([{ id: "existing", venueId: args.venue, date: args.date, time: args.time, partySize: 2 }]);
    await run(bookCommand, { ...args, yes: true, idempotent: true });
    expect(mocks.providers[0].book).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.mock.calls[0]![0] as string)).toHaveProperty("reservationId", "existing");
  });
  it("does not retry rejected credentials", async () => {
    mocks.providers[0].listReservations.mockRejectedValue(new ProviderError("credential rejected", "alpha"));
    await expect(run(bookCommand, { ...args, yes: true, idempotent: true })).rejects.toThrow("credential rejected");
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(1);
    expect(mocks.providers[0].book).not.toHaveBeenCalled();
  });
  it("retries a fetch connection reset", async () => {
    const failure = new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    mocks.providers[0].listReservations.mockRejectedValueOnce(failure);
    await run(bookCommand, { ...args, yes: true, idempotent: true });
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(2);
    expect(mocks.providers[0].book).toHaveBeenCalledTimes(1);
  });
  it.each(["CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", undefined])("does not retry a permanent or unclassified fetch failure (%s)", async code => {
    const failure = new TypeError("fetch failed", { cause: Object.assign(new Error("TLS failure"), { code }) });
    mocks.providers[0].listReservations.mockRejectedValue(failure);
    await expect(run(bookCommand, { ...args, yes: true, idempotent: true })).rejects.toBe(failure);
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(1);
    expect(mocks.providers[0].book).not.toHaveBeenCalled();
  });
  it("honors Retry-After before retrying a lookup", async () => {
    mocks.providers[0].listReservations.mockRejectedValueOnce(new ProviderError("cooldown", "alpha", true, 1_000));
    await run(bookCommand, { ...args, yes: true, idempotent: true });
    expect(retryDelay).toHaveBeenCalledWith(1_000);
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(2);
    expect(mocks.providers[0].book).toHaveBeenCalledTimes(1);
  });
  it.each([6_000, 3_000])("fails closed when Retry-After %s exceeds the remaining wait budget", async delay => {
    mocks.providers[0].listReservations.mockRejectedValue(new ProviderError("cooldown", "alpha", true, delay));
    await expect(run(bookCommand, { ...args, yes: true, idempotent: true })).rejects.toThrow("retry wait budget");
    expect(mocks.providers[0].listReservations).toHaveBeenCalledTimes(delay === 6_000 ? 1 : 2);
    expect(mocks.providers[0].book).not.toHaveBeenCalled();
  });
  it("rejects unsupported duplicate checks", async () => {
    mocks.providers[0].capabilities.list = false;
    await expect(run(bookCommand, { ...args, yes: true, idempotent: true })).rejects.toThrow(/list/);
  });
  it("keeps separately scoped and bare targets distinct", async () => {
    mocks.providers[1].getAvailability.mockResolvedValue([{ time: "18:00", token: "slot" }]);
    await run(earliestCommand, { venues: "alpha:venue,beta:venue,venue", within: "1", party: "2", json: true });
    const rows = JSON.parse(stdout.mock.calls[0]![0] as string).results;
    expect(rows).toHaveLength(3);
    expect(rows.map((row: any) => row.provider).sort()).toEqual(["alpha", "beta", "beta"]);
  });
  it.each(["missing:venue", "beta:venue"])("rejects invalid scoped target %s", async venues => {
    mocks.providers[1].capabilities.availability = false;
    await expect(run(earliestCommand, { venues, within: "1", party: "2" })).rejects.toThrow();
    expect(mocks.providers[0].getAvailability).not.toHaveBeenCalled();
  });
  it.each(["wat", "0", "-1", "1.5", "Infinity", "9007199254740992"])("rejects numeric flag %s before any search or preview", async value => {
    await expect(run(searchCommand, { query: "venue", limit: value })).rejects.toThrow(/limit/);
    await expect(run(snipeCommand, { ...args, party: value, "release-at": "2035-01-01T00:00Z", "dry-run": true })).rejects.toThrow(/party/);
    expect(mocks.providers[0].searchVenues).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });
  it("doctor reports an invalid default provider", async () => {
    mocks.providers = [];
    await run(doctorCommand, { json: true, "fail-on": "error" });
    const report = JSON.parse(stdout.mock.calls[0]![0] as string);
    expect(report.health).toBe("error");
    expect(report.defaults.error).toMatch(/provider/);
    expect(process.exitCode).toBe(5);
  });
  it("returns the queued integration job when metadata lookup fails", async () => {
    vi.stubEnv("RESTAURANT_CLI_ENABLE_SNIPE", "1");
    const tools = new Map<string, any>();
    createOpenClawEntry().register({ registerTool: (tool: any) => tools.set(tool.name, tool) } as any);
    const result = await tools.get("restaurant_schedule_snipe").execute("call", { provider: "alpha", venueId: "venue", date: "2035-01-01", time: "19:00", partySize: 2, releaseAt: "2035-01-01T00:00Z" });
    expect(JSON.parse(result.content[0].text)).toHaveProperty("jobId");
  });
});
