import { modelServerEndpoint } from '../../../lib/modelEndpoint';
import type { ModelServerSample } from '../../../lib/types';

/** Keep an explicit port and a canonical host for comparing discovery and manual input. */
export function discoveredUrl(server: Pick<ModelServerSample, 'port' | 'connect_host'>): string | null {
  // The agent excludes this metadata address from the otherwise eligible IPv6 ULA range.
  if (server.connect_host?.toLowerCase() === 'fd00:ec2::254') return null;
  return modelServerEndpoint(server)?.toLowerCase() ?? null;
}

/** Match the agent's check_base_url before offering a load test or looking up a discovered limit.
 * Restrict the literal syntax before URL parsing so aliases like 127.1 cannot become other targets. */
export function codingUrl(raw: string): string | null {
  const text = raw.trim();
  const parts = /^(https?):\/\/(localhost|[0-9.]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?(\/[\p{L}\p{N}_./-]*)?$/iu.exec(text);
  if (!parts || !URL.canParse(text)) return null;
  const parsed = new URL(text);
  const host = parsed.hostname;
  if (!host.startsWith('[') && host !== parts[2]?.toLowerCase()) return null;
  const port = parts[3] ? Number(parts[3]) : parsed.protocol === 'https:' ? 443 : 80;
  // Reuse discovery's LAN and reserved-port checks. The agent also accepts literal localhost.
  const address = host === 'localhost' ? undefined : host.replace(/^\[|\]$/g, '');
  if (!discoveredUrl({ port, connect_host: address })) return null;
  const path = (parts[4] ?? '').replace(/\/+$/, '');
  const base = path.replace(/\/v1$/, '');
  // The agent takes off one /v1. Preserve a proxy's own /v1 prefix on the wire.
  const prefix = base.endsWith('/v1') || base.endsWith('/') ? path : base;
  return `${parsed.protocol}//${host}:${port}${prefix}`;
}
