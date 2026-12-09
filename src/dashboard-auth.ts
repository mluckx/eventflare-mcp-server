/**
 * Dashboard and analytics auth.
 *
 * The key is accepted only as a header (X-Dashboard-Key, Bearer, or HTTP Basic
 * password). Query strings are ignored so the key does not land in access logs
 * or Referer headers. When DASHBOARD_KEY is unset the routes stay closed.
 */

import { createHash, timingSafeEqual } from "node:crypto";

type Headers = Record<string, string | string[] | undefined>;

export function dashboardKeyConfigured(): boolean {
  return dashboardKey().length > 0;
}

export function dashboardAuthorized(headers: Headers): boolean {
  const expected = dashboardKey();
  if (!expected) return false;
  const presented = presentedKey(headers);
  if (presented === null) return false;
  return safeEqual(presented, expected);
}

function dashboardKey(): string {
  return (process.env.DASHBOARD_KEY || "").trim();
}

function presentedKey(headers: Headers): string | null {
  const custom = headers["x-dashboard-key"];
  if (typeof custom === "string" && custom.length > 0) return custom;

  const authorization = headers.authorization ?? headers.Authorization;
  if (typeof authorization !== "string") return null;

  if (/^Bearer\s+/i.test(authorization)) {
    const token = authorization.replace(/^Bearer\s+/i, "").trim();
    return token.length ? token : null;
  }

  const basic = authorization.match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!basic) return null;
  try {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const split = decoded.indexOf(":");
    const password = split >= 0 ? decoded.slice(split + 1) : decoded;
    return password.length ? password : null;
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}
