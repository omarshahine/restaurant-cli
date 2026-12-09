import { expect, it, vi } from "vitest";
import { ResyClient } from "../../../src/providers/resy/client.js";

it.each([401, 429, 503])("preserves HTTP %s when reading the error body fails", async status => {
  const response = new Response("synthetic", { status, headers: { "Retry-After": "2" } });
  vi.spyOn(response, "text").mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
  const client = new ResyClient({ apiKey: "synthetic", authToken: "synthetic" }, {
    fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response),
  });
  await expect(client.listReservations()).rejects.toMatchObject({
    name: "ProviderError", retryable: status !== 401, retryAfterMs: 2000,
    message: expect.stringContaining(String(status)),
  });
});

it.each([408, 429, 500, 501, 502, 503, 504, 505, 599])("classifies HTTP %s explicitly", async status => {
  const client = new ResyClient({ apiKey: "synthetic", authToken: "synthetic" }, {
    fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("synthetic", { status })),
  });
  await expect(client.listReservations()).rejects.toMatchObject({
    retryable: [408, 429, 500, 502, 503, 504].includes(status),
  });
});

it("keeps successful-response body failures as transport failures", async () => {
  const response = new Response("synthetic");
  const error = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  vi.spyOn(response, "text").mockRejectedValue(error);
  const client = new ResyClient({ apiKey: "synthetic", authToken: "synthetic" }, {
    fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response),
  });
  await expect(client.listReservations()).rejects.toBe(error);
});
