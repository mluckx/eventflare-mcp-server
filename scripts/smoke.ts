/**
 * Live smoke test against the public Eventflare CMS.
 * Calls all 7 tools for Paris, Lisbon, Barcelona, Amsterdam, and Brussels.
 * Prints a compact report. Exits 1 if any city comes back empty or auth fails.
 *
 * Does not print tokens, emails, or street addresses.
 */

delete process.env.EVENTFLARE_API_TOKEN;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { registerTools } = await import("../src/tools.js");
const { VERSION } = await import("../src/version.js");

const CITIES = ["paris", "lisbon", "barcelona", "amsterdam", "brussels"] as const;

const mcp = new McpServer({ name: "eventflare", version: VERSION });
registerTools(mcp);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await mcp.connect(serverTransport);
const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(clientTransport);

const problems: string[] = [];

function textOf(result: { content?: unknown }): string {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .map((block) => {
      if (block && typeof block === "object" && "text" in block) return String((block as { text: unknown }).text);
      return "";
    })
    .join("\n");
}

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  if (result.isError) {
    problems.push(`${name} ${JSON.stringify(args)} isError: ${text.slice(0, 240)}`);
    return { error: text.slice(0, 240) };
  }
  if (/authentication failed/i.test(text) || /venueEmail|jobPhone/.test(text)) {
    problems.push(`${name} leaked an auth failure or a blocked field`);
  }
  try {
    return JSON.parse(text);
  } catch {
    problems.push(`${name} returned non-JSON`);
    return { error: text.slice(0, 240) };
  }
}

const listed = await client.listTools();
const toolNames = listed.tools.map((tool) => tool.name).sort();
const readOnly = listed.tools.every((tool) => tool.annotations?.readOnlyHint === true);
if (toolNames.length !== 7 || !readOnly) {
  problems.push(`expected 7 read-only tools, got ${toolNames.join(",")}`);
}

const cities = await call("list_cities", { region: "europe" });
const slugs = new Set((cities.cities || []).map((city: { slug: string }) => city.slug));
for (const city of CITIES) {
  if (!slugs.has(city)) problems.push(`list_cities europe missing ${city}`);
}

const report: Record<string, unknown> = {
  version: VERSION,
  tools: toolNames,
  read_only: readOnly,
  europe_cities: cities.total_cities,
  cities: {} as Record<string, unknown>,
};

const unknown = await call("search_venues", { city: "lisbon", category: "not-a-real-category", limit: 1 });
const unknownOk = unknown.error === "Unknown venue category" && Array.isArray(unknown.valid_categories) && unknown.valid_categories.length > 0;
if (!unknownOk) problems.push("unknown category did not return the live category list");
report.live_category_slugs = (unknown.valid_categories || []).map((category: { slug: string }) => category.slug);

for (const city of CITIES) {
  const search = await call("search_venues", { city, limit: 3 });
  const first = search.results?.[0];
  if (!first?.name || !(search.total_count > 0)) problems.push(`${city} search empty`);

  const details = first?.slug
    ? await call("get_venue_details", { city, venue_slug: first.slug })
    : { error: "no slug" };
  if (details.name !== first?.name) problems.push(`${city} details mismatch`);

  const info = await call("get_city_info", { city });
  if (!(info.venue_count > 0)) problems.push(`${city} city info empty`);
  if (!String(info.price_coverage_note || "").includes("out of")) problems.push(`${city} city price note missing coverage`);

  const pricing = await call("get_pricing_guide", { city });
  if (!(pricing.city_venue_count > 0)) problems.push(`${city} pricing empty`);
  if (!String(pricing.coverage_note || "").includes("out of")) problems.push(`${city} pricing note missing coverage`);
  const hourly = pricing.price_per_hour || {};
  if (hourly.venues_with_price > hourly.venues_in_city) problems.push(`${city} hourly coverage exceeds city count`);

  const advice = await call("find_expert_advice", { city, limit: 3 });
  if (!(advice.total_count > 0) || !(advice.articles?.length > 0)) problems.push(`${city} expert advice empty`);

  const quote = await call("request_quote", {
    city,
    venue_slug: first?.slug,
    event_type: "workshop",
    capacity: 40,
  });
  const inquiry = String(quote.inquiry_url || "");
  if (!inquiry.includes("eventflare.io") || !inquiry.includes("utm_source=mcp") || quote.creates_lead !== false) {
    problems.push(`${city} quote link missing`);
  }

  (report.cities as Record<string, unknown>)[city] = {
    search_total: search.total_count,
    sample: first?.name,
    sample_url: first?.url?.split("?")[0],
    city_venues: info.venue_count,
    city_price_note: info.price_coverage_note,
    categories: (info.categories || []).slice(0, 5).map((category: { slug: string; count: number }) => `${category.slug}:${category.count}`),
    pricing_note: pricing.coverage_note,
    hourly: hourly.venues_with_price,
    day: pricing.price_per_day?.venues_with_price,
    currency: pricing.currency,
    advice_total: advice.total_count,
    advice_sample: advice.articles?.[0]?.title,
    quote_host: (() => {
      try {
        return new URL(inquiry).host;
      } catch {
        return "";
      }
    })(),
    quote_creates_lead: quote.creates_lead,
  };
}

const categorySearch = await call("search_venues", { city: "lisbon", category: "conference-venues", limit: 2 });
if (!(categorySearch.total_count > 0)) problems.push("lisbon conference-venues search empty");
report.lisbon_conference_venues = categorySearch.total_count;

report.problems = problems;
console.log(JSON.stringify(report, null, 2));

await client.close();
await mcp.close();
process.exit(problems.length ? 1 : 0);
