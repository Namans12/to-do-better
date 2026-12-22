import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isLoopbackHost } from "./serverConfig.js";

const MB = 1024 * 1024;
const DEFAULT_BODY_LIMIT = 1 * MB;
// A sync package holds the whole database, activity history included.
const SYNC_IMPORT_BODY_LIMIT = 50 * MB;

function hostnameOf(url: string) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The API has no login, so it only answers the app itself. Checking Origin stops
 * other websites from sending changes through the user's browser. Checking Host
 * stops them from reading data by pointing their own domain at this computer
 * (DNS rebinding).
 *
 * This guards against browsers, not against other devices: those can send any
 * header they like, which is why the server listens on loopback by default.
 */
export function requireTrustedCaller(allowedHosts: string[] = []): MiddlewareHandler {
  const allowed = new Set(allowedHosts.map((host) => host.toLowerCase()));
  const isTrusted = (hostname: string | null) =>
    hostname !== null && (isLoopbackHost(hostname) || allowed.has(hostname));

  return async (c, next) => {
    const host = c.req.header("host");
    if (!isTrusted(hostnameOf(host === undefined ? c.req.url : `http://${host}`))) {
      return c.json({ error: "This address is not allowed. Add it to NODES_ALLOWED_HOSTS." }, 403);
    }
    // Browsers leave Origin out of same-origin reads; other tools never send it.
    const origin = c.req.header("origin");
    if (origin !== undefined && !isTrusted(hostnameOf(origin))) {
      return c.json({ error: "Requests from this website are not allowed." }, 403);
    }
    await next();
  };
}

export function limitBodySize(): MiddlewareHandler {
  const limit = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => c.json({ error: "Request is too large." }, 413) });
  const standard = limit(DEFAULT_BODY_LIMIT);
  const syncImport = limit(SYNC_IMPORT_BODY_LIMIT);
  return (c, next) => (c.req.path === "/api/sync/import" ? syncImport : standard)(c, next);
}
