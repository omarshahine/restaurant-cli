import { afterEach, expect, it } from "vitest";
import { gqlAvailability, resetSession, lookupRestaurantId } from "../../../src/providers/opentable/api.js";
import { parseGqlAvailabilityResponse } from "../../../src/providers/opentable/availability.js";
afterEach(resetSession);
const ctx = { venueId: "venue", date: "2035-01-01", partySize: 2 };
it("rejects explicit GraphQL failures without usable availability", () => {
  expect(() => parseGqlAvailabilityResponse({ errors: [{ message: "query failed" }] }, ctx)).toThrow(/query failed/);
  expect(() => parseGqlAvailabilityResponse({ data: { availability: [null] }, errors: [{ message: "query failed" }] }, ctx)).toThrow();
  expect(parseGqlAvailabilityResponse({ data: { availability: [] } }, ctx)).toEqual([]);
  expect(parseGqlAvailabilityResponse({ data: { availability: [] }, errors: [{ message: "other query failed" }] }, ctx)).toEqual([]);
});
it.each(["homepage", "graphql", "lookup"])("wraps %s transport errors", async stage => {
  const failure = new TypeError("network failed");
  const fetchImpl = async (url: unknown) => {
    if (stage === "homepage" || (stage === "graphql" && String(url).includes("gql")) || (stage === "lookup" && String(url).includes("/r/"))) throw failure;
    return new Response('{"__CSRF_TOKEN__":"synthetic"}');
  };
  const promise = stage === "lookup" ? lookupRestaurantId("venue", { fetchImpl: fetchImpl as typeof fetch }) : gqlAvailability({ restaurantId: "1", date: ctx.date, partySize: 2 }, { fetchImpl: fetchImpl as typeof fetch });
  await expect(promise).rejects.toMatchObject({ name: "ProviderError", cause: failure });
});
