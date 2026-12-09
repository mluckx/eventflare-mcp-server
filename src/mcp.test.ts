import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clearCache } from "./cache.js";
import { clientIp } from "./client-ip.js";
import { dashboardAuthorized, dashboardKeyConfigured } from "./dashboard-auth.js";
import {
  findExpertAdvice,
  getPricingGuide,
  resetUpstreamAuthForTests,
  searchVenues,
} from "./eventflare-client.js";
import { plainText } from "./plain-text.js";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  clearCache();
  resetUpstreamAuthForTests();
  delete process.env.EVENTFLARE_API_TOKEN;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.EVENTFLARE_API_TOKEN;
  delete process.env.DASHBOARD_KEY;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("plain text drops tags and keeps words", () => {
  assert.equal(plainText("<p>Hello <strong>Lisbon</strong></p>"), "Hello Lisbon");
  assert.equal(plainText("<script>alert(1)</script><p>Venue</p>"), "Venue");
  assert.equal(plainText("a&amp;b"), "a&b");
});

test("client IP uses X-Real-IP and ignores a spoofed X-Forwarded-For", () => {
  const ip = clientIp({
    headers: {
      "x-real-ip": "203.0.113.8",
      "x-forwarded-for": "198.51.100.9, 203.0.113.8",
    },
    socket: { remoteAddress: "10.0.0.1" },
  });
  assert.equal(ip, "203.0.113.8");
});

test("client IP ignores X-Forwarded-For when Railway has not set X-Real-IP", () => {
  const ip = clientIp({
    headers: { "x-forwarded-for": "198.51.100.9" },
    socket: { remoteAddress: "::ffff:127.0.0.1" },
  });
  assert.equal(ip, "127.0.0.1");
});

test("dashboard stays closed without a key and ignores query-only callers", () => {
  assert.equal(dashboardKeyConfigured(), false);
  process.env.DASHBOARD_KEY = "correct-horse";
  assert.equal(dashboardAuthorized({}), false);
  assert.equal(dashboardAuthorized({ "x-dashboard-key": "wrong" }), false);
  assert.equal(dashboardAuthorized({ "x-dashboard-key": "correct-horse" }), true);
  assert.equal(dashboardAuthorized({ authorization: "Bearer correct-horse" }), true);
  const basic = Buffer.from("dashboard:correct-horse").toString("base64");
  assert.equal(dashboardAuthorized({ authorization: `Basic ${basic}` }), true);
});

test("search maps a flat Strapi v5 venue and does not send a token by default", async () => {
  const seen: { auth?: string }[] = [];
  globalThis.fetch = async (_input, init) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    seen.push({ auth: headers.Authorization || headers.authorization });
    return jsonResponse({
      data: [
        {
          id: 11,
          documentId: "doc-11",
          title: "River Room",
          slug: "river-room",
          content: "<p>Boardroom <em>light</em></p>",
          updatedAt: "2026-11-02T00:00:00.000Z",
          jobCurrency: "€",
          priceCalculatedPerHour: 80,
          jobPriceDay: "600",
          highestSetupCapacity: 40,
          lowestSetupCapacity: 8,
          jobSetupBoardroom: 12,
          regions: [{ name: "Lisbon", url: "lisbon", country: "Portugal" }],
          categories: [{ name: "Conference", slug: "conference-venues" }],
          amenities: [{ name: "WiFi" }],
          featuredImg: { url: "https://assets.eventflare.io/room.webp" },
          venueEmail: "hidden@example.com",
        },
      ],
      meta: { pagination: { page: 1, pageSize: 1, pageCount: 1, total: 4 } },
    });
  };

  const result = await searchVenues({ city: "lisbon", limit: 1 });
  assert.equal(result.total, 4);
  assert.equal(result.venues[0].name, "River Room");
  assert.equal(result.venues[0].city, "Lisbon");
  assert.deepEqual(result.venues[0].categorySlugs, ["conference-venues"]);
  assert.equal(result.venues[0].description, "Boardroom light");
  assert.equal(result.venues[0].pricePerHour, 80);
  assert.equal(result.venues[0].imageUrl, "https://assets.eventflare.io/room.webp");
  assert.equal(JSON.stringify(result).includes("hidden@example.com"), false);
  assert.equal(JSON.stringify(result).includes("venueEmail"), false);
  assert.equal(seen[0].auth, undefined);
});

test("search still reads a Strapi v4 attributes payload", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      data: [
        {
          id: 5,
          attributes: {
            title: "Old Room",
            slug: "old-room",
            content: "<p>Hello</p>",
            jobCurrency: "€",
            priceCalculatedPerHour: 10,
            highestSetupCapacity: 20,
            lowestSetupCapacity: 8,
            regions: { data: [{ attributes: { name: "Paris", url: "paris", country: "France" } }] },
            categories: { data: [{ attributes: { name: "Meeting", slug: "meeting-rooms" } }] },
          },
        },
      ],
      meta: { pagination: { total: 1 } },
    });
  const result = await searchVenues({ city: "paris", limit: 1 });
  assert.equal(result.venues[0].name, "Old Room");
  assert.equal(result.venues[0].city, "Paris");
  assert.deepEqual(result.venues[0].categorySlugs, ["meeting-rooms"]);
});

test("a rejected token falls back to anonymous read once", async () => {
  process.env.EVENTFLARE_API_TOKEN = "rejected-token";
  const auths: Array<string | undefined> = [];
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    const headers = (init?.headers || {}) as Record<string, string>;
    auths.push(headers.Authorization);
    if (calls === 1) return jsonResponse({ error: { message: "Missing or invalid credentials" } }, 401);
    return jsonResponse({
      data: [],
      meta: { pagination: { page: 1, pageSize: 5, pageCount: 1, total: 3 } },
    });
  };

  const first = await findExpertAdvice({ city: "lisbon", limit: 5 });
  assert.equal(first.total, 3);
  assert.equal(auths[0], "Bearer rejected-token");
  assert.equal(auths[1], undefined);

  clearCache();
  await findExpertAdvice({ city: "porto", limit: 1 });
  assert.deepEqual(auths.slice(1), [undefined, undefined]);
});

test("expert advice reads the flat article collection", async () => {
  let url = "";
  globalThis.fetch = async (input) => {
    url = String(input);
    return jsonResponse({
      data: [
        {
          id: 9,
          title: "Summit notes",
          slug: "summit-notes",
          description: "<p>Ignore this html</p>",
          publishedAt: "2026-08-14T16:48:07.632Z",
          authorName: "Case Writer",
          Seo: { metaDescription: "How the summit was hosted in Lisbon." },
          categories: [{ name: "Conference", slug: "conference-venues" }],
        },
      ],
      meta: { pagination: { total: 84 } },
    });
  };
  const result = await findExpertAdvice({ city: "lisbon", limit: 1 });
  assert.match(url, /\/expert-advices\?/);
  assert.match(url, /lisbon/);
  assert.equal(result.total, 84);
  assert.equal(result.articles[0].shortDescription, "How the summit was hosted in Lisbon.");
  assert.equal(result.articles[0].url, "https://eventflare.io/expert-advice/lisbon/summit-notes");
  assert.equal(result.articles[0].shortDescription.includes("<p>"), false);
});

test("pricing coverage states priced venues out of the city total", async () => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/regions")) {
      return jsonResponse({ data: [{ name: "Lisbon", currencyType: "€(EUR)" }] });
    }
    return jsonResponse({
      data: [
        { priceCalculatedPerHour: 100, jobPriceDay: "800", jobCurrency: "€", categories: [{ name: "Conference", slug: "conference-venues" }] },
        { priceCalculatedPerHour: null, jobPriceDay: "", jobCurrency: "€", categories: [] },
      ],
      meta: { pagination: { page: 1, pageSize: 100, pageCount: 1, total: 10 } },
    });
  };
  const guide = await getPricingGuide({ city: "lisbon" });
  assert.equal(guide.cityVenueCount, 10);
  assert.equal(guide.pricePerHour.venuesWithPrice, 1);
  assert.equal(guide.pricePerHour.venuesInCity, 10);
  assert.equal(guide.pricePerDay.venuesWithPrice, 1);
  assert.match(guide.coverageNote, /1 venue with a public hourly price, out of 10 venues in Lisbon/);
});

test("server card matches the registry schema limits and the package version", () => {
  const card = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(card.version, VERSION);
  assert.equal(pkg.version, VERSION);
  assert.ok(card.description.length >= 1 && card.description.length <= 100);
  assert.equal(card.remotes[0].type, "streamable-http");
  assert.equal(card.remotes[0].url, "https://eventflare-mcp-server-production.up.railway.app/mcp");
  assert.equal(card.name, "io.github.mluckx/eventflare-mcp-server");
  assert.equal(JSON.stringify(card).includes("eyJ"), false);
});

test("all seven tools are read-only and category is not a hard-coded enum", async () => {
  const mcp = new McpServer({ name: "eventflare", version: VERSION });
  registerTools(mcp);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "unit", version: "1.0.0" });
  await client.connect(clientTransport);
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "find_expert_advice",
    "get_city_info",
    "get_pricing_guide",
    "get_venue_details",
    "list_cities",
    "request_quote",
    "search_venues",
  ]);
  for (const tool of listed.tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
  }
  const search = listed.tools.find((tool) => tool.name === "search_venues");
  const category = (search?.inputSchema as { properties?: Record<string, { enum?: string[] }> })?.properties?.category;
  assert.equal(category?.enum, undefined);
  const quote = listed.tools.find((tool) => tool.name === "request_quote");
  assert.match(quote?.description || "", /does not create a lead/);
  await client.close();
  await mcp.close();
});
