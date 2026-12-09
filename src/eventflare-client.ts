/**
 * Eventflare CMS client.
 *
 * Strapi v5 on content.eventflare.io returns flat documents (no attributes
 * wrapper) and answers anonymous reads of the public fields. A bearer token
 * is optional: it is sent only when EVENTFLARE_API_TOKEN is set. A 401 from
 * that token is remembered and later calls use anonymous public read, because
 * an invalid token makes Strapi reject the request even when anonymous works.
 *
 * Field allowlists stay on every /spaces call. Contact fields such as
 * venueEmail and jobPhone are rejected by the public role (400) and are
 * never requested.
 */

import { cacheGet, cacheSet, cacheKey } from "./cache.js";
import { redactVenue, redactCity, redactArticle, redactExpert } from "./redact.js";
import { plainText } from "./plain-text.js";

const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

const SPACE_FIELDS = [
  "title",
  "slug",
  "content",
  "updatedAt",
  "jobPriceHalfday",
  "jobPriceDay",
  "jobCurrency",
  "jobSetupBoardroom",
  "jobSetupTheatre",
  "jobSetupClassroom",
  "jobSetupUshape",
  "jobSetupDining",
  "jobSetupStanding",
  "jobSetupWorkshop",
  "jobSetupReception",
  "jobSetupSquare",
  "lowestSetupCapacity",
  "highestSetupCapacity",
  "priceCalculatedPerHour",
  "mainFeatures",
  "isTopChoice",
  "isFeatured",
  "popularity",
  "venueFlag",
  "timezone",
  "parkingDescription",
  "venueName",
  "spaceName",
];

const REGION_FIELDS = [
  "name",
  "url",
  "country",
  "continent",
  "currencyType",
  "geoLatitude",
  "geoLongitude",
  "displayOnHome",
];

const EMPLOYEE_FIELDS = [
  "authorName",
  "slug",
  "title",
  "role",
  "shortDescription",
  "heroDescription",
  "hubspotSchedulerLink",
];

let tokenRejected = false;
let loggedTokenRejection = false;

export function resetUpstreamAuthForTests(): void {
  tokenRejected = false;
  loggedTokenRejection = false;
}

function apiBase(): string {
  return (process.env.EVENTFLARE_API_URL || "https://content.eventflare.io/api").replace(/\/$/, "");
}

function siteBase(): string {
  return (process.env.EVENTFLARE_URL || "https://eventflare.io").replace(/\/$/, "");
}

function apiToken(): string {
  return (process.env.EVENTFLARE_API_TOKEN || "").trim();
}

export function cmsHost(): string {
  try {
    return new URL(apiBase()).host;
  } catch {
    return "content.eventflare.io";
  }
}

export function upstreamAuth(): {
  tokenConfigured: boolean;
  tokenRejected: boolean;
  auth: "anonymous" | "bearer";
} {
  const tokenConfigured = apiToken().length > 0;
  return {
    tokenConfigured,
    tokenRejected,
    auth: tokenConfigured && !tokenRejected ? "bearer" : "anonymous",
  };
}

if (!apiToken()) {
  console.error(
    "[eventflare-client] EVENTFLARE_API_TOKEN is not set. Using anonymous public read."
  );
}

// ---------- Types ----------

export interface VenueSummary {
  id: number;
  documentId: string | null;
  name: string;
  slug: string;
  city: string;
  citySlug: string;
  country: string;
  category: string[];
  categorySlugs: string[];
  capacity: { min: number; max: number };
  setupTypes: Record<string, number>;
  pricePerHour: number | null;
  pricePerDay: string | null;
  priceHalfDay: string | null;
  currency: string;
  features: string[];
  labels: string[];
  amenities: string[];
  activities: string[];
  neighborhood: string | null;
  rating: number | null;
  ratingsCount: number | null;
  popularity: number | null;
  isTopChoice: boolean;
  isFeatured: boolean;
  description: string;
  imageUrl: string | null;
  url: string;
  quoteUrl: string;
  updatedAt: string | null;
  address?: string | null;
  quotableSummary?: string;
}

export interface CityInfo {
  name: string;
  slug: string;
  country: string;
  continent: string;
  currency: string;
  lat: number;
  lng: number;
  featuredOnHomepage: boolean;
  url: string;
}

export interface ExpertArticle {
  id: number;
  title: string;
  slug: string;
  citySlug: string;
  shortDescription: string;
  url: string;
  publishedAt: string | null;
  author: string | null;
  categories: { name: string; slug: string }[];
}

export interface LocalExpert {
  authorName: string;
  role: string;
  shortDescription: string;
  schedulerUrl: string | null;
  city: string;
}

export interface VenueCategory {
  name: string;
  slug: string;
}

export interface PriceBand {
  min: number | null;
  avg: number | null;
  max: number | null;
  venuesWithPrice: number;
  venuesMatched: number;
  venuesInCity: number;
}

export interface PricingGuide {
  city: string;
  citySlug: string;
  cityVenueCount: number;
  matchedVenueCount: number;
  currency: string;
  asOf: string;
  pricePerHour: PriceBand;
  pricePerDay: PriceBand;
  byCategory: {
    category: string;
    slug: string;
    avgPerHour: number;
    venuesWithPrice: number;
  }[];
  coverageNote: string;
  complete: boolean;
}

// ---------- Core fetch ----------

function noteTokenRejected(): void {
  tokenRejected = true;
  if (!loggedTokenRejection) {
    loggedTokenRejection = true;
    console.error(
      "[eventflare-client] EVENTFLARE_API_TOKEN was rejected (401). Further requests use anonymous public read."
    );
  }
}

async function apiGet<T = any>(
  path: string,
  params: Record<string, string | string[]> = {},
  attempt = 0
): Promise<T> {
  const url = new URL(`${apiBase()}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) {
      v.forEach((vv) => url.searchParams.append(k, vv));
    } else {
      url.searchParams.set(k, v);
    }
  }

  const ck = cacheKey("evf", { path, ...params });
  const cached = cacheGet<T>(ck);
  if (cached) return cached;

  const headers: Record<string, string> = { Accept: "application/json" };
  const token = apiToken();
  const sendAuth = token.length > 0 && !tokenRejected;
  if (sendAuth) headers.Authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers,
      signal: controller.signal,
    });

    if (res.status === 401 && sendAuth && attempt === 0) {
      noteTokenRejected();
      return apiGet<T>(path, params, 1);
    }

    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 240);
      } catch {
        detail = "";
      }
      console.error(`[eventflare-client] ${res.status} on ${path} ${detail}`);
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          "Eventflare API authentication failed. Public read is unavailable for this request."
        );
      }
      if (res.status === 404) throw new Error("Resource not found.");
      throw new Error("Eventflare API temporarily unavailable.");
    }

    const data = (await res.json()) as T;
    cacheSet(ck, data, CACHE_TTL_MS);
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

export async function checkCms(): Promise<{
  ok: boolean;
  host: string;
  auth: "anonymous" | "bearer";
  tokenConfigured: boolean;
  tokenRejected: boolean;
}> {
  try {
    await apiGet("/regions", {
      "pagination[pageSize]": "1",
      "fields[0]": "name",
    });
    const auth = upstreamAuth();
    return { ok: true, host: cmsHost(), ...auth };
  } catch {
    const auth = upstreamAuth();
    return { ok: false, host: cmsHost(), ...auth };
  }
}

// ---------- Shape helpers (v5 flat, v4 attributes still accepted) ----------

function unwrap(item: any): any {
  if (!item || typeof item !== "object") return {};
  if (item.attributes && typeof item.attributes === "object") {
    return { id: item.id, documentId: item.documentId, ...item.attributes };
  }
  return item;
}

function entries(value: any): any[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(unwrap);
  if (Array.isArray(value.data)) return value.data.map(unwrap);
  return [];
}

function imageUrl(img: any): string | null {
  const media = unwrap(img?.data || img);
  if (!media || typeof media !== "object" || Array.isArray(media)) return null;
  const formats = media.formats;
  return formats?.large?.url || formats?.medium?.url || media.url || null;
}

function assignFields(params: Record<string, string>, fields: string[]): void {
  fields.forEach((field, index) => {
    params[`fields[${index}]`] = field;
  });
}

function positiveNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.replace(/,/g, "").trim()) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function roundMoney(n: number): number {
  return Math.round(n);
}

function average(values: number[]): number | null {
  if (!values.length) return null;
  return roundMoney(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function band(values: number[], venuesMatched: number, venuesInCity: number): PriceBand {
  if (!values.length) {
    return {
      min: null,
      avg: null,
      max: null,
      venuesWithPrice: 0,
      venuesMatched,
      venuesInCity,
    };
  }
  return {
    min: roundMoney(Math.min(...values)),
    avg: average(values),
    max: roundMoney(Math.max(...values)),
    venuesWithPrice: values.length,
    venuesMatched,
    venuesInCity,
  };
}

function mostCommon(values: string[], fallback: string): string {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  let best = fallback;
  let seen = 0;
  for (const [value, count] of counts) {
    if (count > seen) {
      best = value;
      seen = count;
    }
  }
  return best;
}

function cityLabel(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function venueWord(count: number): string {
  return `${count} ${count === 1 ? "venue" : "venues"}`;
}

function coverageSentence(opts: {
  city: string;
  hourly: number;
  daily: number;
  matched: number;
  inCity: number;
  filtered: boolean;
  complete: boolean;
  fetched: number;
}): string {
  const place = opts.city;
  const matchedClause = opts.filtered
    ? `${venueWord(opts.matched)} matching these filters, out of ${venueWord(opts.inCity)} in ${place}`
    : `${venueWord(opts.inCity)} in ${place}`;
  const lines = [
    `The hourly range is based on ${venueWord(opts.hourly)} with a public hourly price, out of ${matchedClause}.`,
    `The day range is based on ${venueWord(opts.daily)} with a public day price, out of ${matchedClause}.`,
    "Venues without a public price are quoted on request.",
  ];
  if (!opts.complete) {
    lines.push(
      `Price figures use the ${opts.fetched} venues fetched out of ${opts.matched} matches.`
    );
  }
  return lines.join(" ");
}

function spacePopulate(params: Record<string, string>, withImage: boolean): void {
  params["populate[regions][fields][0]"] = "name";
  params["populate[regions][fields][1]"] = "url";
  params["populate[regions][fields][2]"] = "country";
  params["populate[categories][fields][0]"] = "name";
  params["populate[categories][fields][1]"] = "slug";
  params["populate[labels][fields][0]"] = "name";
  params["populate[amenities][fields][0]"] = "name";
  params["populate[activities][fields][0]"] = "title";
  params["populate[activities][fields][1]"] = "slug";
  if (withImage) params["populate[featuredImg][fields][0]"] = "url";
}

function mapVenueRaw(item: any): VenueSummary {
  const a = unwrap(item);
  const region = entries(a.regions)[0] || {};
  const citySlug = region.url || "";
  const cityName = region.name || "";
  const country = region.country || "";

  const categoryEntries = entries(a.categories);
  const categories = categoryEntries.map((c) => c.name).filter(Boolean);
  const categorySlugs = categoryEntries.map((c) => c.slug).filter(Boolean);
  const labels = entries(a.labels).map((l) => l.name).filter(Boolean);
  const amenities = entries(a.amenities).map((am) => am.name).filter(Boolean);
  const activities = entries(a.activities).map((ac) => ac.title).filter(Boolean);

  const setupTypes: Record<string, number> = {};
  const setups: [string, unknown][] = [
    ["boardroom", a.jobSetupBoardroom],
    ["theatre", a.jobSetupTheatre],
    ["classroom", a.jobSetupClassroom],
    ["ushape", a.jobSetupUshape],
    ["dining", a.jobSetupDining],
    ["standing", a.jobSetupStanding],
    ["workshop", a.jobSetupWorkshop],
    ["reception", a.jobSetupReception],
    ["square", a.jobSetupSquare],
  ];
  for (const [name, value] of setups) {
    const n = positiveNumber(value);
    if (n) setupTypes[name] = n;
  }

  const lo = positiveNumber(a.lowestSetupCapacity) || 0;
  const hi = positiveNumber(a.highestSetupCapacity) || 0;
  const hourly = positiveNumber(a.priceCalculatedPerHour);
  const currency = a.jobCurrency || "€";
  const name = a.title || a.spaceName || a.venueName || "";
  const slug = a.slug || "";
  const venueUrl = `${siteBase()}/spaces/${citySlug}/${slug}`;
  const ppl = lo && hi ? `${lo}–${hi} guests` : hi ? `up to ${hi} guests` : "";
  const price = hourly ? `from ${currency}${roundMoney(hourly)}/hr` : "";
  const description = plainText(a.content, 500);
  const features = a.mainFeatures
    ? String(a.mainFeatures)
        .split(",")
        .map((feature) => plainText(feature, 80))
        .filter(Boolean)
    : [];

  return {
    id: Number(item.id || a.id) || 0,
    documentId: a.documentId || item.documentId || null,
    name,
    slug,
    city: cityName,
    citySlug,
    country,
    category: categories,
    categorySlugs,
    capacity: { min: lo, max: hi },
    setupTypes,
    pricePerHour: hourly,
    pricePerDay: a.jobPriceDay ? String(a.jobPriceDay) : null,
    priceHalfDay: a.jobPriceHalfday ? String(a.jobPriceHalfday) : null,
    currency,
    features,
    labels,
    amenities,
    activities,
    neighborhood: null,
    rating: null,
    ratingsCount: null,
    popularity: positiveNumber(a.popularity),
    isTopChoice: !!a.isTopChoice,
    isFeatured: !!a.isFeatured,
    description,
    imageUrl: imageUrl(a.featuredImg),
    url: venueUrl,
    quoteUrl: `${venueUrl}#inquiry`,
    updatedAt: a.updatedAt || null,
    quotableSummary: [name, cityName, ppl, price, venueUrl].filter(Boolean).join(" — "),
  };
}

function mapCityRaw(item: any): CityInfo {
  const a = unwrap(item);
  return {
    name: a.name,
    slug: a.url,
    country: a.country || "",
    continent: a.continent || "",
    currency: a.currencyType || "",
    lat: parseFloat(a.geoLatitude) || 0,
    lng: parseFloat(a.geoLongitude) || 0,
    featuredOnHomepage: !!a.displayOnHome,
    url: `${siteBase()}/venues/${a.url}`,
  };
}

async function fetchAllSpaces(
  params: Record<string, string>
): Promise<{ items: any[]; total: number; complete: boolean }> {
  const first = await apiGet<any>("/spaces", {
    ...params,
    "pagination[page]": "1",
    "pagination[pageSize]": String(PAGE_SIZE),
  });
  const items = [...(first.data || [])];
  const total = first.meta?.pagination?.total ?? items.length;
  const pageCount = first.meta?.pagination?.pageCount ?? 1;
  const lastPage = Math.min(pageCount, MAX_PAGES);
  const queue: number[] = [];
  for (let page = 2; page <= lastPage; page++) queue.push(page);

  async function worker(): Promise<void> {
    while (queue.length) {
      const page = queue.shift();
      if (page === undefined) return;
      const data = await apiGet<any>("/spaces", {
        ...params,
        "pagination[page]": String(page),
        "pagination[pageSize]": String(PAGE_SIZE),
      });
      for (const row of data.data || []) items.push(row);
    }
  }

  const workers = Array.from({ length: Math.min(4, queue.length) }, () => worker());
  await Promise.all(workers);
  return { items, total, complete: pageCount <= MAX_PAGES && items.length >= total };
}

async function countSpaces(citySlug: string): Promise<number> {
  const params: Record<string, string> = {
    "filters[regions][url][$eq]": citySlug,
    "pagination[pageSize]": "1",
    "fields[0]": "title",
  };
  const data = await apiGet<any>("/spaces", params);
  return data.meta?.pagination?.total ?? 0;
}

// ---------- Public API ----------

export async function listVenueCategories(): Promise<VenueCategory[]> {
  const data = await apiGet<any>("/getCategories");
  const items = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
  const categories: VenueCategory[] = [];
  for (const item of items) {
    const slug = typeof item?.slug === "string" ? item.slug : "";
    const name = typeof item?.name === "string" ? item.name : slug;
    if (!slug) continue;
    categories.push({ name, slug });
  }
  categories.sort((a, b) => a.name.localeCompare(b.name));
  return categories;
}

export async function searchVenues(opts: {
  city: string;
  capacityMin?: number;
  capacityMax?: number;
  category?: string;
  eventType?: string;
  limit?: number;
}): Promise<{ venues: VenueSummary[]; total: number; cityUrl: string }> {
  const limit = Math.min(opts.limit || 10, 25);
  const citySlug = opts.city.toLowerCase();
  const params: Record<string, string> = {
    "pagination[page]": "1",
    "pagination[pageSize]": String(limit),
    sort: "popularity:desc",
  };
  assignFields(params, SPACE_FIELDS);
  spacePopulate(params, true);
  params["filters[regions][url][$eq]"] = citySlug;
  if (opts.capacityMin) params["filters[highestSetupCapacity][$gte]"] = String(opts.capacityMin);
  if (opts.capacityMax) params["filters[lowestSetupCapacity][$lte]"] = String(opts.capacityMax);
  if (opts.category) params["filters[categories][slug][$eq]"] = opts.category;
  if (opts.eventType) params["filters[activities][slug][$containsi]"] = opts.eventType;

  const data = await apiGet<any>("/spaces", params);
  const venues = (data.data || []).map(mapVenueRaw).map(redactVenue);
  const total = data.meta?.pagination?.total ?? venues.length;
  return {
    venues,
    total,
    cityUrl: `${siteBase()}/venues/${citySlug}`,
  };
}

export async function getVenueBySlug(citySlug: string, venueSlug: string): Promise<VenueSummary | null> {
  const params: Record<string, string> = {
    "pagination[pageSize]": "1",
    "filters[slug][$eq]": venueSlug,
    "filters[regions][url][$eq]": citySlug.toLowerCase(),
  };
  assignFields(params, SPACE_FIELDS);
  spacePopulate(params, true);
  const data = await apiGet<any>("/spaces", params);
  if (!data.data?.length) return null;
  return redactVenue(mapVenueRaw(data.data[0]));
}

export async function listCities(
  region?: "europe" | "asia" | "middle-east" | "americas" | "oceania" | "all"
): Promise<CityInfo[]> {
  const params: Record<string, string> = {
    "pagination[pageSize]": "100",
    sort: "name:asc",
  };
  assignFields(params, REGION_FIELDS);
  if (region && region !== "all") {
    const map: Record<string, string> = {
      europe: "Europe",
      asia: "Asia",
      "middle-east": "Middle East",
      americas: "America",
      oceania: "Oceania",
    };
    params["filters[continent][$eqi]"] = map[region] || "";
  }
  const data = await apiGet<any>("/regions", params);
  return (data.data || []).map(mapCityRaw).map(redactCity);
}

export async function getCityInfo(citySlug: string): Promise<{
  city: CityInfo | null;
  venueCount: number;
  categories: { name: string; slug: string; count: number }[];
  priceRange: {
    min: number | null;
    max: number | null;
    currency: string;
    venuesWithPrice: number;
    venuesInCity: number;
  };
  priceCoverageNote: string;
  categoriesComplete: boolean;
}> {
  const slug = citySlug.toLowerCase();
  const cityParams: Record<string, string> = {
    "filters[url][$eq]": slug,
    "pagination[pageSize]": "1",
  };
  assignFields(cityParams, REGION_FIELDS);
  const cityData = await apiGet<any>("/regions", cityParams);
  const city = cityData.data?.[0] ? redactCity(mapCityRaw(cityData.data[0])) : null;

  const venueParams: Record<string, string> = {
    "filters[regions][url][$eq]": slug,
    "populate[categories][fields][0]": "name",
    "populate[categories][fields][1]": "slug",
  };
  assignFields(venueParams, ["priceCalculatedPerHour", "jobCurrency", "title"]);
  const { items, total, complete } = await fetchAllSpaces(venueParams);

  const catCounts = new Map<string, { name: string; slug: string; count: number }>();
  const prices: number[] = [];
  const currencies: string[] = [];
  for (const space of items) {
    const row = unwrap(space);
    const hourly = positiveNumber(row.priceCalculatedPerHour);
    if (hourly) {
      prices.push(hourly);
      if (row.jobCurrency) currencies.push(String(row.jobCurrency));
    }
    for (const cat of entries(row.categories)) {
      const catSlug = cat.slug || "";
      const name = cat.name || catSlug;
      if (!catSlug) continue;
      const existing = catCounts.get(catSlug);
      if (existing) existing.count++;
      else catCounts.set(catSlug, { name, slug: catSlug, count: 1 });
    }
  }

  const currency = mostCommon(currencies, city?.currency || "€");
  const label = city?.name || cityLabel(slug);
  const withPrice = prices.length;
  return {
    city,
    venueCount: total,
    categories: [...catCounts.values()].sort((a, b) => b.count - a.count),
    priceRange: {
      min: prices.length ? roundMoney(Math.min(...prices)) : null,
      max: prices.length ? roundMoney(Math.max(...prices)) : null,
      currency,
      venuesWithPrice: withPrice,
      venuesInCity: total,
    },
    priceCoverageNote: `The hourly range is based on ${venueWord(withPrice)} with a public hourly price, out of ${venueWord(total)} in ${label}.`,
    categoriesComplete: complete,
  };
}

export async function getPricingGuide(opts: {
  city: string;
  eventType?: string;
  capacity?: number;
}): Promise<PricingGuide> {
  const citySlug = opts.city.toLowerCase();
  const filtered = !!(opts.capacity || opts.eventType);
  const params: Record<string, string> = {
    "filters[regions][url][$eq]": citySlug,
    "populate[categories][fields][0]": "name",
    "populate[categories][fields][1]": "slug",
  };
  assignFields(params, ["priceCalculatedPerHour", "jobPriceDay", "jobCurrency", "title"]);
  if (opts.capacity) params["filters[highestSetupCapacity][$gte]"] = String(opts.capacity);
  if (opts.eventType) params["filters[activities][slug][$containsi]"] = opts.eventType;

  const regionParams: Record<string, string> = {
    "filters[url][$eq]": citySlug,
    "pagination[pageSize]": "1",
  };
  assignFields(regionParams, ["name", "currencyType"]);

  const [regionData, matched, cityVenueCount] = await Promise.all([
    apiGet<any>("/regions", regionParams),
    fetchAllSpaces(params),
    filtered ? countSpaces(citySlug) : Promise.resolve(0),
  ]);

  const region = regionData.data?.[0] ? unwrap(regionData.data[0]) : {};
  const cityName = region.name || cityLabel(citySlug);
  const inCity = filtered ? cityVenueCount : matched.total;
  const hourlyPrices: number[] = [];
  const dayPrices: number[] = [];
  const currencies: string[] = [];
  const catPrices = new Map<string, { name: string; slug: string; prices: number[] }>();

  for (const space of matched.items) {
    const row = unwrap(space);
    const hourly = positiveNumber(row.priceCalculatedPerHour);
    const day = positiveNumber(row.jobPriceDay);
    if (row.jobCurrency && (hourly || day)) currencies.push(String(row.jobCurrency));
    if (hourly) hourlyPrices.push(hourly);
    if (day) dayPrices.push(day);
    if (!hourly) continue;
    for (const cat of entries(row.categories)) {
      const slug = cat.slug || cat.name || "other";
      const name = cat.name || slug;
      if (!catPrices.has(slug)) catPrices.set(slug, { name, slug, prices: [] });
      catPrices.get(slug)!.prices.push(hourly);
    }
  }

  const currency = mostCommon(currencies, region.currencyType || "€");
  const hourly = band(hourlyPrices, matched.total, inCity);
  const daily = band(dayPrices, matched.total, inCity);
  return {
    city: cityName,
    citySlug,
    cityVenueCount: inCity,
    matchedVenueCount: matched.total,
    currency,
    asOf: new Date().toISOString().slice(0, 10),
    pricePerHour: hourly,
    pricePerDay: daily,
    byCategory: [...catPrices.values()]
      .map((entry) => ({
        category: entry.name,
        slug: entry.slug,
        avgPerHour: average(entry.prices) || 0,
        venuesWithPrice: entry.prices.length,
      }))
      .sort((a, b) => b.venuesWithPrice - a.venuesWithPrice),
    coverageNote: coverageSentence({
      city: cityName,
      hourly: hourly.venuesWithPrice,
      daily: daily.venuesWithPrice,
      matched: matched.total,
      inCity,
      filtered,
      complete: matched.complete,
      fetched: matched.items.length,
    }),
    complete: matched.complete,
  };
}

export async function findExpertAdvice(opts: {
  city: string;
  category?: string;
  limit?: number;
}): Promise<{ articles: ExpertArticle[]; total: number }> {
  const cityLower = opts.city.toLowerCase();
  const limit = Math.min(opts.limit || 5, 10);
  const params: Record<string, string> = {
    "filters[locations][url][$eq]": cityLower,
    "pagination[page]": "1",
    "pagination[pageSize]": String(limit),
    sort: "publishedAt:desc",
    "fields[0]": "title",
    "fields[1]": "slug",
    "fields[2]": "description",
    "fields[3]": "publishedAt",
    "fields[4]": "authorName",
    "populate[Seo][fields][0]": "metaDescription",
    "populate[categories][fields][0]": "name",
    "populate[categories][fields][1]": "slug",
  };
  if (opts.category) params["filters[categories][slug][$eq]"] = opts.category;

  const data = await apiGet<any>("/expert-advices", params);
  const items = Array.isArray(data?.data) ? data.data : [];
  const articles = items
    .map((item: any) => {
      const a = unwrap(item);
      const summary = plainText(a.Seo?.metaDescription || a.seo?.metaDescription || a.description, 300);
      const categories = entries(a.categories)
        .map((cat) => ({ name: cat.name || "", slug: cat.slug || "" }))
        .filter((cat) => cat.slug);
      return {
        id: Number(item.id || a.id) || 0,
        title: a.title || "",
        slug: a.slug || "",
        citySlug: cityLower,
        shortDescription: summary,
        url: `${siteBase()}/expert-advice/${cityLower}/${a.slug}`,
        publishedAt: a.publishedAt || null,
        author: a.authorName ? String(a.authorName) : null,
        categories,
      };
    })
    .filter((article: ExpertArticle) => article.slug)
    .map(redactArticle);

  return {
    articles,
    total: data.meta?.pagination?.total ?? articles.length,
  };
}

export async function findLocalExpert(citySlug: string): Promise<LocalExpert | null> {
  const params: Record<string, string> = {
    "filters[region][url][$eq]": citySlug.toLowerCase(),
    "pagination[pageSize]": "1",
  };
  assignFields(params, EMPLOYEE_FIELDS);
  try {
    const data = await apiGet<any>("/employees", params);
    if (!data.data?.length) return null;
    const a = unwrap(data.data[0]);
    return redactExpert({
      authorName: a.authorName || a.title || "",
      role: a.role || "Local Event Expert",
      shortDescription: plainText(a.shortDescription || a.heroDescription, 300),
      schedulerUrl: a.hubspotSchedulerLink || null,
      city: citySlug,
    });
  } catch {
    return null;
  }
}
