export interface ServerConfig {
  /** Address to listen on. */
  host: string;
  /** Extra host names, besides this computer's own, that may use the API. */
  allowedHosts: string[];
  /** Whether other devices on the network can connect. */
  exposed: boolean;
}

export const DEFAULT_HOST = "127.0.0.1";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

export function isLoopbackHost(hostname: string) {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function readServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const host = env.NODES_HOST?.trim() || DEFAULT_HOST;
  const exposed = !isLoopbackHost(host);
  const allowedHosts = (env.NODES_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (exposed && !WILDCARD_HOSTS.has(host)) allowedHosts.push(host.toLowerCase());
  return { host, allowedHosts, exposed };
}
