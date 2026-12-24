import type { ModelServerSample } from './types';

// Python's \w includes Unicode letters and numbers. Match the agent's limit in code points.
export const MODEL_RE = /^[\p{L}\p{N}_.:/-]{1,200}$/u;

/** Mirrors the agent's check: an IP literal on the LAN (RFC 1918, IPv6 ULA) or loopback, or "localhost". Link-local,
 * CGNAT/Tailscale (100.64/10), public addresses and DNS names are refused. */
export function isLanHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (v4.slice(1).some((x) => Number(x) > 255)) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (h.includes(':')) return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h); // loopback, ULA fc00::/7
  return false;
}

// Same reserved ports as agent/bench/specs.py. The agent still validates the final request.
const RESERVED_PORTS = new Set([22, 2375, 2376, 9700, 9750]);

/** The benchmark runs on the serving agent. Only older agents and recipes without a sample default
 * to loopback. An explicit null means discovery could not identify an eligible address. */
export function modelServerEndpoint({ port, connect_host: host = '127.0.0.1' }: Pick<ModelServerSample, 'port' | 'connect_host'>): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || RESERVED_PORTS.has(port)) return null;
  if (!host || !/^[a-fA-F0-9:.]+$/.test(host) || !isLanHost(host)) return null;
  const literal = host.includes(':') ? `[${host}]` : host;
  const url = `http://${literal}:${port}`;
  if (!URL.canParse(url) || new URL(url).hostname !== literal.toLowerCase()) return null;
  return url;
}
