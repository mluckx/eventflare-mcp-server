# Eventflare MCP Server

Search corporate event venues on [Eventflare](https://eventflare.io) via the Model Context Protocol. The server is read-only: it returns published venue, city, pricing, and expert-advice data, plus links back to eventflare.io.

Works with MCP clients that speak stdio or Streamable HTTP, including Claude, ChatGPT, Cursor, and other agents.

[![MCP Badge](https://lobehub.com/badge/mcp/mluckx-eventflare-mcp-server)](https://lobehub.com/mcp/mluckx-eventflare-mcp-server)

## Quickest way to connect

**Hosted endpoint:**

```
https://eventflare-mcp-server-production.up.railway.app/mcp
```

Paste that URL into an MCP client that supports remote Streamable HTTP.

The hosted deployment tracks this repository. A code change here does not go live until it is deployed on Railway.

## Tools

Seven tools. All of them are read-only (`readOnlyHint: true`). Inputs are Zod schemas with descriptions, so clients receive a stable JSON Schema.

| Tool | What it returns |
|---|---|
| `search_venues` | Venues in a city, filtered by capacity, a live category slug, and an activity fragment. Includes setup capacities, public listing prices, and venue URLs. |
| `get_venue_details` | One venue by city slug and venue slug. |
| `get_city_info` | Venue count, live category counts, and the hourly price range with how many listings the range is based on, out of the venues in the city. |
| `list_cities` | Every published city (country, continent, homepage featuring, URL). Venue counts are on `get_city_info`, not here. |
| `get_pricing_guide` | Hourly and day listing-price ranges. Each range states how many venues it is based on, out of how many are in the city. |
| `find_expert_advice` | Expert-advice articles for a city, newest first, with the CMS total. Optional category slug. |
| `request_quote` | A link to the Eventflare inquiry flow. It does not create a lead or submit a form. |

Category slugs are loaded from the CMS (`/getCategories`). They are not a fixed enum. `get_city_info` lists the categories present in a city. An unknown slug returns that live list.

`capacity_min` keeps venues whose largest setup holds at least that many guests. `capacity_max` keeps venues whose smallest setup holds at most that many guests.

Availability is not in the CMS. Dates are confirmed on request. Prices are public listing rates; venues without a number are price on request.

Every venue and article result includes a `citation_url` on eventflare.io.

## Discovery

`server.json` is the server card for the [official MCP Registry](https://modelcontextprotocol.io/registry/remote-servers) (schema `2025-12-11`). It points at the hosted Streamable HTTP endpoint. **This repository does not publish the card.** Submitting it is a separate step after review, and the `name` (`io.github.mluckx/eventflare-mcp-server`) has to match the GitHub account that publishes it. If the repo moves to an organisation, change `name` before publishing.

The HTTP server also serves that file at `/.well-known/mcp.json`. That route is optional discovery metadata. It is not a registry listing, and nothing in this repo registers a DNS name.

There is no npm package entry in `server.json`. The copy on npm is an older release and is not updated here.

## Connect to Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "eventflare": {
      "url": "https://eventflare-mcp-server-production.up.railway.app/mcp"
    }
  }
}
```

## Connect to Cursor

In Cursor settings → MCP → add server URL:

```
https://eventflare-mcp-server-production.up.railway.app/mcp
```

## Self-host

```bash
git clone https://github.com/mluckx/eventflare-mcp-server
cd eventflare-mcp-server
npm install
cp .env.example .env
npm run build
npm start
```

`EVENTFLARE_API_TOKEN` is optional. The public CMS answers anonymous reads of the fields this server requests. Set a token only if those reads start requiring one. Do not commit the token.

For HTTP mode (remote MCP):

```bash
TRANSPORT=http PORT=3001 npm start
```

## Safety

- **Read-only.** No bookings, no form posts, no leads. `request_quote` returns a link.
- **Field allowlist.** Contact details, phone numbers, internal notes, and agreement fields are not requested. The public CMS role rejects `venueEmail` and `jobPhone` if they are asked for.
- **Rate limit.** 60 requests per minute per client. Behind Railway, the client address is `X-Real-IP` (the edge overwrites it). `X-Forwarded-For` is not used, because a direct caller can set it. Locally, the socket peer is used.
- **CORS.** `/mcp`, `/health`, and `/.well-known/mcp.json` allow any origin so browser-based MCP clients can connect. `/dashboard` and `/api/analytics` do not.
- **Dashboard.** `/dashboard` and `/api/analytics` return 404 unless `DASHBOARD_KEY` is set. The key is a header (`X-Dashboard-Key`, `Authorization: Bearer`, or HTTP Basic password), never a query parameter.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `EVENTFLARE_API_TOKEN` | empty | Optional CMS bearer token. Anonymous public read is the default. |
| `EVENTFLARE_API_URL` | `https://content.eventflare.io/api` | CMS base URL. See the note below. |
| `EVENTFLARE_URL` | `https://eventflare.io` | Site used for citation links. |
| `TRANSPORT` | `stdio` | `stdio` or `http`. |
| `PORT` | `3001` | HTTP port. |
| `RATE_LIMIT` | `60` | Requests per minute per client IP. |
| `DASHBOARD_KEY` | unset | When unset, the dashboard is closed. |

`content.eventflare.io` is the default because its city counts match the public site (Lisbon is 310 venues there). `v5.eventflare.io` also answers and currently has a slightly different total. Which host is canonical after the Strapi v5 cutover is still an open question; change `EVENTFLARE_API_URL` only after that is confirmed.

## Development

```bash
npm test           # unit tests (mocked CMS)
npm run smoke      # live CMS, all 7 tools, five cities
npm run dev        # stdio, no build step
npm run inspect    # MCP Inspector
```

## About Eventflare

[Eventflare](https://eventflare.io) is the marketplace for corporate event venues: thousands of spaces for meetings, conferences, workshops, dinners, and receptions. Browse venues and send an inquiry at [eventflare.io](https://eventflare.io).

## License

MIT — © [Eventflare](https://eventflare.io)
