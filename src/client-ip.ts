/**
 * Client address for the per-IP rate limit.
 *
 * On Railway's public HTTP edge, X-Real-IP is set to the visitor and any
 * client-supplied copy is overwritten. X-Forwarded-For is not a stable hop
 * count, and the first value is spoofable on a direct connection, so it is
 * ignored. When the header is absent (local stdio/HTTP, or a private-network
 * caller), the socket peer is used.
 *
 * Private *.railway.internal traffic does not pass through that edge, so a
 * workload in the same environment can still set X-Real-IP. That is the
 * Railway trust boundary; this process cannot prove the peer is the edge.
 */

export interface IpRequest {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | null };
}

export function clientIp(req: IpRequest): string {
  const real = singleHeader(req.headers["x-real-ip"]);
  if (real && isIp(real)) return normalize(real);
  const peer = req.socket?.remoteAddress;
  if (peer && isIp(stripZone(peer))) return normalize(peer);
  return "unknown";
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(",")) return undefined;
  return trimmed;
}

function stripZone(ip: string): string {
  const zone = ip.indexOf("%");
  return zone === -1 ? ip : ip.slice(0, zone);
}

function isIp(value: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    return value.split(".").every((part) => {
      const n = Number(part);
      return n >= 0 && n <= 255;
    });
  }
  if (value.includes(":") && value.length <= 45 && /^[0-9a-fA-F:.]+$/.test(value)) {
    return true;
  }
  return false;
}

function normalize(ip: string): string {
  const bare = stripZone(ip.trim());
  const mapped = bare.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped && isIp(mapped[1])) return mapped[1];
  return bare;
}
