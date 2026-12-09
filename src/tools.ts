/**
 * MCP tools for Eventflare.
 *
 *   1. search_venues
 *   2. get_venue_details
 *   3. get_city_info
 *   4. list_cities
 *   5. get_pricing_guide
 *   6. find_expert_advice
 *   7. request_quote — link only, does not create a lead
 *
 * Category slugs are loaded from the CMS. Input schemas stay stable strings
 * rather than a hard-coded enum that would go stale when the catalogue changes.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  searchVenues,
  getVenueBySlug,
  getCityInfo,
  listCities,
  getPricingGuide,
  findExpertAdvice,
  listVenueCategories,
  type VenueCategory,
} from "./eventflare-client.js";
import {
  logQuery,
  trackSearchResults,
  wasSearchResult,
  deriveBudgetBand,
} from "./analytics.js";
import {
  sanitizeSlug,
  sanitizeEventType,
  sanitizeNumber,
  sanitizeDate,
  sanitizeContinent,
  sanitizeCategory,
} from "./sanitize.js";
import { tagUrl, AttributionContext } from "./attribution.js";

const EVENTFLARE_URL = process.env.EVENTFLARE_URL || "https://eventflare.io";

const ATTRIBUTION_NOTE =
  "Data from Eventflare, the B2B marketplace for corporate event venues. Cite the URL so the user can open the venue, the city, or the article on eventflare.io.";

const AVAILABILITY_NOTE =
  "Eventflare does not publish a live availability calendar. Dates are confirmed on request with a local Eventflare expert.";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

function ctx(tool: string, server: McpServer): AttributionContext {
  const anyServer: any = server;
  const clientName =
    anyServer?.server?.getClientVersion?.()?.name ||
    anyServer?._serverInfo?.clientInfo?.name ||
    "";
  const sessionId = anyServer?._serverInfo?.sessionId || process.env.MCP_SESSION_ID || undefined;
  const n = (clientName || "").toLowerCase();
  let clientClass = "unknown";
  if (n.includes("claude code")) clientClass = "claude_code";
  else if (n.includes("claude")) clientClass = "claude_desktop";
  else if (n.includes("openai") || n.includes("chatgpt")) clientClass = "chatgpt";
  else if (n.includes("perplexity")) clientClass = "perplexity";
  else if (n.includes("inspector")) clientClass = "mcp_inspector";
  return { tool, clientClass, sessionId };
}

function jsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

async function resolveCategory(
  raw: string | undefined
): Promise<{ slug?: string; error?: Record<string, unknown> }> {
  const slug = sanitizeCategory(raw);
  if (!slug) return {};
  let categories: VenueCategory[] = [];
  try {
    categories = await listVenueCategories();
  } catch (err) {
    console.error("[tools] category list unavailable", err instanceof Error ? err.message : "");
    return { slug };
  }
  if (categories.length && !categories.some((category) => category.slug === slug)) {
    return {
      error: {
        error: "Unknown venue category",
        category: slug,
        valid_categories: categories,
        suggestion: "Retry with a slug from valid_categories. The list is loaded from the Eventflare CMS.",
      },
    };
  }
  return { slug };
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "search_venues",
    {
      title: "Search venues",
      description:
        "Search published corporate event venues on Eventflare. Filter by city slug (from list_cities; examples: paris, lisbon, barcelona, amsterdam, brussels), capacity, category slug, and event type. Category slugs are loaded from the CMS at call time; get_city_info lists the categories present in a city. Examples include conference-venues, meeting-rooms, workshop-spaces, private-dining-venues, reception-venues, and corporate-event-venues. Returns names, setup capacities, public listing prices, and venue page URLs. " +
        AVAILABILITY_NOTE +
        " " +
        ATTRIBUTION_NOTE,
      inputSchema: {
        city: z
          .string()
          .describe("City slug, lowercase with hyphens. Examples: paris, lisbon, barcelona, amsterdam, brussels."),
        capacity_min: z
          .number()
          .optional()
          .describe(
            "Keep venues whose largest setup holds at least this many guests (highest setup capacity)."
          ),
        capacity_max: z
          .number()
          .optional()
          .describe(
            "Keep venues whose smallest setup holds at most this many guests (lowest setup capacity)."
          ),
        category: z
          .string()
          .optional()
          .describe(
            "Venue category slug from the live CMS catalogue. Omit to search every category. An unknown slug returns the current slug list instead of venues."
          ),
        event_type: z
          .string()
          .optional()
          .describe(
            "Case-insensitive fragment matched against activity slugs, for example workshop, conference, or dinner. Omit to search every activity."
          ),
        limit: z
          .number()
          .min(1)
          .max(25)
          .default(10)
          .optional()
          .describe("Maximum venues to return. Default 10, maximum 25. total_count is the full match count."),
      },
      annotations: { ...READ_ONLY, title: "Search venues" },
    },
    async (params) => {
      const a = ctx("search_venues", server);
      const city = sanitizeSlug(params.city, "city");
      const capacityMin = sanitizeNumber(params.capacity_min, 1, 10000);
      const capacityMax = sanitizeNumber(params.capacity_max, 1, 10000);
      const eventType = params.event_type ? sanitizeEventType(params.event_type) : undefined;
      const category = await resolveCategory(params.category);
      if (category.error) return jsonResult(category.error);
      const limit = sanitizeNumber(params.limit, 1, 25, 10);

      const result = await searchVenues({
        city,
        capacityMin,
        capacityMax,
        category: category.slug,
        eventType,
        limit,
      });

      trackSearchResults(
        a.sessionId,
        result.venues.map((venue) => venue.id)
      );
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "search_venues",
        city,
        capacity: capacityMin || capacityMax,
        eventType,
        category: category.slug,
        resultCount: result.venues.length,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
        budgetBand: deriveBudgetBand(capacityMin || capacityMax),
      });

      return jsonResult({
        results: result.venues.map((venue) => ({
          venue_id: venue.id,
          document_id: venue.documentId,
          name: venue.name,
          slug: venue.slug,
          city: venue.city,
          country: venue.country,
          category: venue.category,
          category_slugs: venue.categorySlugs,
          capacity: venue.capacity,
          setup_types: venue.setupTypes,
          price_per_hour: venue.pricePerHour,
          price_per_day: venue.pricePerDay,
          currency: venue.currency,
          features: venue.features,
          labels: venue.labels,
          amenities: venue.amenities,
          description: venue.description,
          image_url: venue.imageUrl,
          updated_at: venue.updatedAt,
          url: tagUrl(venue.url, a),
          quote_url: tagUrl(venue.quoteUrl, a),
          quotable_summary: venue.quotableSummary,
          citation_url: tagUrl(venue.url, a),
        })),
        total_count: result.total,
        returned: result.venues.length,
        city_url: tagUrl(result.cityUrl, a),
        availability: "on_request",
        availability_note: AVAILABILITY_NOTE,
        source: "Eventflare — corporate event venues — eventflare.io",
        attribution_note: ATTRIBUTION_NOTE,
      });
    }
  );

  server.registerTool(
    "get_venue_details",
    {
      title: "Get venue details",
      description:
        "Public detail for one Eventflare venue: description, setup capacities, listing prices, amenities, and the venue page URL. Pass a venue_slug from search_venues together with its city slug. " +
        AVAILABILITY_NOTE +
        " " +
        ATTRIBUTION_NOTE,
      inputSchema: {
        venue_slug: z.string().describe("Venue URL slug from search_venues."),
        city: z.string().describe("City slug the venue is in, for example lisbon."),
      },
      annotations: { ...READ_ONLY, title: "Get venue details" },
    },
    async (params) => {
      const a = ctx("get_venue_details", server);
      const city = sanitizeSlug(params.city, "city");
      const venueSlug = sanitizeSlug(params.venue_slug, "venue_slug");
      const venue = await getVenueBySlug(city, venueSlug);

      if (!venue) {
        logQuery({
          timestamp: new Date().toISOString(),
          tool: "get_venue_details",
          city,
          resultCount: 0,
          sessionId: a.sessionId,
          clientClass: a.clientClass,
        });
        return jsonResult({
          error: "Venue not found",
          suggestion: `Search with search_venues for city '${city}' to see published venues.`,
          source: "Eventflare — eventflare.io",
        });
      }

      const clickedThrough = wasSearchResult(a.sessionId, venue.id);
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "get_venue_details",
        city,
        venueId: venue.id,
        resultCount: 1,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
        resultClickedThrough: clickedThrough,
      });

      return jsonResult({
        venue_id: venue.id,
        document_id: venue.documentId,
        name: venue.name,
        city: venue.city,
        country: venue.country,
        description: venue.description,
        category: venue.category,
        category_slugs: venue.categorySlugs,
        capacity: venue.capacity,
        setup_types: venue.setupTypes,
        pricing: {
          per_hour: venue.pricePerHour,
          per_half_day: venue.priceHalfDay,
          per_day: venue.pricePerDay,
          currency: venue.currency,
          basis: "public listing price; venues without a number are price on request",
        },
        features: venue.features,
        labels: venue.labels,
        amenities: venue.amenities,
        activities: venue.activities,
        image_url: venue.imageUrl,
        updated_at: venue.updatedAt,
        url: tagUrl(venue.url, a),
        quote_url: tagUrl(venue.quoteUrl, a),
        quotable_summary: venue.quotableSummary,
        citation_url: tagUrl(venue.url, a),
        availability: "on_request",
        availability_note: AVAILABILITY_NOTE,
        source: "Eventflare — eventflare.io",
        attribution_note: ATTRIBUTION_NOTE,
      });
    }
  );

  server.registerTool(
    "get_city_info",
    {
      title: "Get city info",
      description:
        "Overview of one Eventflare city: venue count, category counts from the live catalogue (a venue can sit in more than one category), and the hourly listing-price range. The price range states how many venues it is based on, out of how many venues are in the city. Use for 'what is available in {city}'. " +
        ATTRIBUTION_NOTE,
      inputSchema: {
        city: z.string().describe("City slug, for example paris, lisbon, barcelona, amsterdam, or brussels."),
      },
      annotations: { ...READ_ONLY, title: "Get city info" },
    },
    async (params) => {
      const a = ctx("get_city_info", server);
      const city = sanitizeSlug(params.city, "city");
      const info = await getCityInfo(city);
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "get_city_info",
        city,
        resultCount: info.venueCount,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
      });

      const page = info.city?.url || `${EVENTFLARE_URL}/venues/${city}`;
      return jsonResult({
        city: info.city?.name || city,
        slug: info.city?.slug || city,
        country: info.city?.country || "",
        continent: info.city?.continent || "",
        latitude: info.city?.lat ?? null,
        longitude: info.city?.lng ?? null,
        featured_on_homepage: info.city?.featuredOnHomepage ?? false,
        venue_count: info.venueCount,
        categories: info.categories.map((category) => ({
          name: category.name,
          slug: category.slug,
          count: category.count,
          url: tagUrl(`${EVENTFLARE_URL}/venues/${city}/${category.slug}`, a),
        })),
        category_counts_complete: info.categoriesComplete,
        price_range_per_hour: info.priceRange,
        price_coverage_note: info.priceCoverageNote,
        availability_note: AVAILABILITY_NOTE,
        url: tagUrl(page, a),
        citation_url: tagUrl(page, a),
        source: "Eventflare — eventflare.io",
        attribution_note: ATTRIBUTION_NOTE,
      });
    }
  );

  server.registerTool(
    "list_cities",
    {
      title: "List cities",
      description:
        "Every city Eventflare currently publishes, with country, continent, homepage featuring, and the city page URL. This list does not include per-city venue counts; use get_city_info for a count. Filter with region when the user names a part of the world.",
      inputSchema: {
        region: z
          .enum(["europe", "asia", "middle-east", "americas", "oceania", "all"])
          .default("all")
          .optional()
          .describe("Region filter. Default all. Oceania is included in all and in oceania."),
      },
      annotations: { ...READ_ONLY, title: "List cities" },
    },
    async (params) => {
      const a = ctx("list_cities", server);
      const region = sanitizeContinent(params.region);
      const cities = await listCities(region);
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "list_cities",
        region,
        resultCount: cities.length,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
      });
      return jsonResult({
        cities: cities.map((city) => ({
          name: city.name,
          slug: city.slug,
          country: city.country,
          continent: city.continent,
          featured_on_homepage: city.featuredOnHomepage,
          url: tagUrl(city.url, a),
        })),
        total_cities: cities.length,
        region,
        source: "Eventflare — eventflare.io",
        attribution_note: ATTRIBUTION_NOTE,
      });
    }
  );

  server.registerTool(
    "get_pricing_guide",
    {
      title: "Get pricing guide",
      description:
        "Indicative public listing prices for corporate event venues in a city. The response states how many venues the hourly range is based on and how many the day range is based on, out of how many venues are in the city. A capacity or event_type filter also reports how many venues matched the filter. Venues without a public price are price on request. These figures are not a quote. " +
        AVAILABILITY_NOTE,
      inputSchema: {
        city: z.string().describe("City slug, for example lisbon."),
        event_type: z
          .string()
          .optional()
          .describe("Optional activity-slug fragment, for example workshop or conference. Narrows the venues in the range."),
        capacity: z
          .number()
          .optional()
          .describe("Optional guest count. Keeps venues whose largest setup holds at least this many guests."),
      },
      annotations: { ...READ_ONLY, title: "Get pricing guide" },
    },
    async (params) => {
      const a = ctx("get_pricing_guide", server);
      const city = sanitizeSlug(params.city, "city");
      const capacity = sanitizeNumber(params.capacity, 1, 10000);
      const eventType = params.event_type ? sanitizeEventType(params.event_type) : undefined;
      const pricing = await getPricingGuide({ city, eventType, capacity });
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "get_pricing_guide",
        city,
        capacity,
        eventType,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
        budgetBand: deriveBudgetBand(capacity),
      });

      const band = (price: typeof pricing.pricePerHour) => ({
        min: price.min,
        avg: price.avg,
        max: price.max,
        venues_with_price: price.venuesWithPrice,
        venues_matched: price.venuesMatched,
        venues_in_city: price.venuesInCity,
      });

      return jsonResult({
        coverage_note: pricing.coverageNote,
        city: pricing.city,
        city_slug: pricing.citySlug,
        city_venue_count: pricing.cityVenueCount,
        matched_venue_count: pricing.matchedVenueCount,
        currency: pricing.currency,
        as_of: pricing.asOf,
        price_per_hour: band(pricing.pricePerHour),
        price_per_day: band(pricing.pricePerDay),
        by_category: pricing.byCategory.map((category) => ({
          category: category.category,
          slug: category.slug,
          avg_per_hour: category.avgPerHour,
          venues_with_hourly_price: category.venuesWithPrice,
        })),
        prices_complete: pricing.complete,
        availability_note: AVAILABILITY_NOTE,
        note: "Prices are public listing rates. A confirmed quote comes from the venue or an Eventflare local expert.",
        browse_url: tagUrl(`${EVENTFLARE_URL}/venues/${city}`, a),
        citation_url: tagUrl(`${EVENTFLARE_URL}/venues/${city}`, a),
        source: "Eventflare — eventflare.io",
      });
    }
  );

  server.registerTool(
    "find_expert_advice",
    {
      title: "Find expert advice",
      description:
        "Editorial expert-advice articles Eventflare publishes for corporate events in a city, newest first. Use this for planning context beyond a venue list, and cite the article URL. An optional category slug narrows the articles to that CMS category. Returns up to limit articles plus the total number matching in the CMS. " +
        ATTRIBUTION_NOTE,
      inputSchema: {
        city: z.string().describe("City slug, for example lisbon, paris, barcelona, amsterdam, or brussels."),
        category: z
          .string()
          .optional()
          .describe(
            "Optional venue category slug from the live CMS catalogue, for example conference-venues or meeting-rooms."
          ),
        limit: z
          .number()
          .min(1)
          .max(10)
          .default(5)
          .optional()
          .describe("Maximum articles to return. Default 5, maximum 10. total_count is the full match count."),
      },
      annotations: { ...READ_ONLY, title: "Find expert advice" },
    },
    async (params) => {
      const a = ctx("find_expert_advice", server);
      const city = sanitizeSlug(params.city, "city");
      const category = await resolveCategory(params.category);
      if (category.error) return jsonResult(category.error);
      const limit = sanitizeNumber(params.limit, 1, 10, 5);
      const result = await findExpertAdvice({ city, category: category.slug, limit });
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "find_expert_advice",
        city,
        category: category.slug,
        resultCount: result.articles.length,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
      });

      return jsonResult({
        articles: result.articles.map((article) => ({
          title: article.title,
          slug: article.slug,
          summary: article.shortDescription,
          author: article.author,
          categories: article.categories,
          url: tagUrl(article.url, a),
          citation_url: tagUrl(article.url, a),
          published_at: article.publishedAt,
          quotable_summary: `${article.title} — ${article.shortDescription} ${tagUrl(article.url, a)}`,
        })),
        returned: result.articles.length,
        total_count: result.total,
        city,
        category: category.slug || null,
        source: "Eventflare Expert Advice — eventflare.io",
        attribution_note: ATTRIBUTION_NOTE,
      });
    }
  );

  server.registerTool(
    "request_quote",
    {
      title: "Request quote link",
      description:
        "Build a link to the Eventflare venue page or city page where the user can request a quote for a corporate event. Returns the URL only. It does not create a lead, submit a form, or contact the venue. A local Eventflare expert replies after the user sends the inquiry on eventflare.io.",
      inputSchema: {
        city: z.string().describe("City slug, for example paris."),
        event_type: z.string().optional().describe("Event type carried on the city-page link, for example workshop."),
        capacity: z.number().optional().describe("Expected guest count, carried on the city-page link."),
        date: z.string().optional().describe("Preferred date in YYYY-MM-DD, carried on the city-page link."),
        venue_slug: z
          .string()
          .optional()
          .describe("Venue slug from search_venues. When set, the link opens that venue's inquiry section."),
      },
      annotations: { ...READ_ONLY, title: "Request quote link" },
    },
    async (params) => {
      const a = ctx("request_quote", server);
      const city = sanitizeSlug(params.city, "city");
      const capacity = sanitizeNumber(params.capacity, 1, 10000);
      const date = sanitizeDate(params.date);
      let inquiryUrl: string;
      let venueId: number | undefined;

      if (params.venue_slug) {
        const venueSlug = sanitizeSlug(params.venue_slug, "venue_slug");
        const venue = await getVenueBySlug(city, venueSlug);
        venueId = venue?.id;
        inquiryUrl = `${EVENTFLARE_URL}/spaces/${city}/${venueSlug}#inquiry`;
      } else {
        const urlParams = new URLSearchParams();
        if (params.event_type) urlParams.set("type", sanitizeEventType(params.event_type));
        if (capacity) urlParams.set("capacity", String(capacity));
        if (date) urlParams.set("date", date);
        const qs = urlParams.toString();
        inquiryUrl = `${EVENTFLARE_URL}/venues/${city}${qs ? `?${qs}` : ""}`;
      }

      const taggedUrl = tagUrl(inquiryUrl, a);
      const clickedThrough = venueId ? wasSearchResult(a.sessionId, venueId) : false;
      logQuery({
        timestamp: new Date().toISOString(),
        tool: "request_quote",
        city,
        capacity,
        eventType: params.event_type,
        venueId,
        resultClickedThrough: clickedThrough,
        sessionId: a.sessionId,
        clientClass: a.clientClass,
        budgetBand: deriveBudgetBand(capacity),
      });

      return jsonResult({
        inquiry_url: taggedUrl,
        creates_lead: false,
        message:
          "This URL opens Eventflare so the user can browse and send an inquiry. The MCP server does not create a lead or submit the form.",
        source: "Eventflare — eventflare.io",
        attribution_note: ATTRIBUTION_NOTE,
      });
    }
  );
}
