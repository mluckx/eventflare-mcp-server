/**
 * Eventflare MCP Server
 *
 * Read-only venue, city, pricing, and expert-advice tools for AI clients.
 * Streamable HTTP is the hosted transport (Railway). stdio remains the default
 * for local clients.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./tools.js";
import { getAnalyticsSummary } from "./analytics.js";
import { getDashboardHtml } from "./dashboard.js";
import { checkRateLimit, recordRequest, getStats } from "./rate-limiter.js";
import { getCacheStats } from "./cache.js";
import { checkCms } from "./eventflare-client.js";
import { clientIp } from "./client-ip.js";
import { dashboardAuthorized, dashboardKeyConfigured } from "./dashboard-auth.js";
import { VERSION } from "./version.js";

const server = new McpServer({
  name: "eventflare",
  version: VERSION,
});

registerTools(server);

function createMcpServer() {
  const sessionServer = new McpServer({ name: "eventflare", version: VERSION });
  registerTools(sessionServer);
  return sessionServer;
}

function loadServerCard(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const path of [join(here, "..", "server.json"), join(here, "server.json")]) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      // try the next location (src/ during dev, dist/ in the image)
    }
  }
  return JSON.stringify({
    name: "io.github.mluckx/eventflare-mcp-server",
    description: "Eventflare MCP server card was not bundled.",
    version: VERSION,
  });
}

const SERVER_CARD = loadServerCard();

function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url || "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

function isPublicPath(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/mcp/") || pathname === "/health" || pathname === "/.well-known/mcp.json";
}

function applyPublicCors(res: import("node:http").ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, mcp-session-id, mcp-protocol-version, last-event-id"
  );
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, mcp-protocol-version");
  res.setHeader("Access-Control-Max-Age", "86400");
}

const transport = process.env.TRANSPORT || "stdio";

if (transport === "http") {
  const { StreamableHTTPServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/streamableHttp.js"
  );
  const { createServer } = await import("node:http");
  const PORT = parseInt(process.env.PORT || "3001", 10);
  const RATE_LIMIT = parseInt(process.env.RATE_LIMIT || "60", 10);

  const transports = new Map<string, InstanceType<typeof StreamableHTTPServerTransport>>();

  const httpServer = createServer(async (req, res) => {
    const pathname = pathnameOf(req.url);

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (isPublicPath(pathname)) applyPublicCors(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const ip = clientIp(req);

    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
      const { allowed, remaining, resetAt } = checkRateLimit(ip, RATE_LIMIT);
      res.setHeader("X-RateLimit-Limit", String(RATE_LIMIT));
      res.setHeader("X-RateLimit-Remaining", String(remaining));
      res.setHeader("X-RateLimit-Reset", String(Math.ceil(resetAt / 1000)));

      if (!allowed) {
        recordRequest(true);
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Rate limit exceeded",
            message: `Max ${RATE_LIMIT} requests per minute.`,
          })
        );
        return;
      }
      recordRequest(false);
    }

    if (pathname === "/health") {
      const stats = getStats();
      const cacheStats = getCacheStats();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cms = await Promise.race([
        checkCms().finally(() => {
          if (timer) clearTimeout(timer);
        }),
        new Promise<Awaited<ReturnType<typeof checkCms>>>((resolve) => {
          timer = setTimeout(
            () =>
              resolve({
                ok: false,
                host: "content.eventflare.io",
                auth: "anonymous",
                tokenConfigured: !!(process.env.EVENTFLARE_API_TOKEN || "").trim(),
                tokenRejected: false,
              }),
            4000
          );
        }),
      ]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: cms.ok ? "ok" : "degraded",
          server: "eventflare-mcp",
          version: VERSION,
          cms: {
            ok: cms.ok,
            host: cms.host,
            auth: cms.auth,
            token_configured: cms.tokenConfigured,
            token_rejected: cms.tokenRejected,
          },
          security: {
            rate_limit: `${RATE_LIMIT}/min`,
            requests_total: stats.total,
            requests_blocked: stats.blocked,
            cache_entries: cacheStats.entries,
            dashboard: dashboardKeyConfigured() ? "key" : "closed",
          },
        })
      );
      return;
    }

    if (pathname === "/.well-known/mcp.json") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      });
      res.end(SERVER_CARD);
      return;
    }

    if (pathname === "/dashboard" || pathname === "/api/analytics") {
      if (!dashboardKeyConfigured()) {
        res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (!dashboardAuthorized(req.headers)) {
        if (pathname === "/dashboard") {
          res.writeHead(401, {
            "Content-Type": "text/plain",
            "WWW-Authenticate": 'Basic realm="Eventflare MCP"',
            "Cache-Control": "no-store",
          });
          res.end("Unauthorized");
          return;
        }
        res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (pathname === "/dashboard") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(getDashboardHtml(VERSION));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(getAnalyticsSummary()));
      return;
    }

    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString();

        let parsedBody: unknown = undefined;
        if (raw.length) {
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32700, message: "Parse error: body is not valid JSON" },
                id: null,
              })
            );
            return;
          }
        }

        if (sessionId && transports.has(sessionId)) {
          const existing = transports.get(sessionId)!;
          await existing.handleRequest(req, res, parsedBody);
        } else {
          const sessionServer = createMcpServer();
          const sessionTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (id) => {
              transports.set(id, sessionTransport);
            },
          });
          sessionTransport.onclose = () => {
            const id = [...transports.entries()].find(([, value]) => value === sessionTransport)?.[0];
            if (id) transports.delete(id);
          };
          await sessionServer.connect(sessionTransport);
          await sessionTransport.handleRequest(req, res, parsedBody);
        }
        return;
      }

      if (req.method === "GET") {
        if (sessionId && transports.has(sessionId)) {
          await transports.get(sessionId)!.handleRequest(req, res);
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No session. Send a POST first." }));
        return;
      }

      if (req.method === "DELETE") {
        if (sessionId && transports.has(sessionId)) {
          const existing = transports.get(sessionId)!;
          await existing.handleRequest(req, res);
          transports.delete(sessionId);
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. MCP endpoint is at /mcp" }));
  });

  httpServer.listen(PORT, () => {
    console.error(`Eventflare MCP server v${VERSION} (HTTP) running on port ${PORT}`);
    console.error(`MCP endpoint: http://localhost:${PORT}/mcp`);
    console.error(`Server card:  http://localhost:${PORT}/.well-known/mcp.json`);
    console.error(`Health:       http://localhost:${PORT}/health`);
    console.error(`Rate limit:   ${RATE_LIMIT} req/min per client IP (X-Real-IP, else socket peer)`);
    console.error(
      `API token:    ${
        (process.env.EVENTFLARE_API_TOKEN || "").trim()
          ? "optional token set"
          : "not set — anonymous public read"
      }`
    );
    console.error(`Dashboard:    ${dashboardKeyConfigured() ? "locked" : "closed (DASHBOARD_KEY unset)"}`);
    console.error(
      `Sink:         ${
        process.env.OPENPANEL_CLIENT_ID
          ? "OpenPanel"
          : process.env.ANALYTICS_SINK_URL
            ? "Webhook"
            : "local only"
      }`
    );
  });
} else {
  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
  console.error(`Eventflare MCP server v${VERSION} running on stdio`);
}
