// Wall-mode logic: tile grid shape, sorting/filtering, interconnect throughput per node, the alert ticker. Pure, unit-tested.
import type { Status } from '../../design/components/StatusPill';
import { bitrateParts, type Formatter } from '../../lib/format';
import type { TimeRange } from '../../lib/prefs';
import type { Event, NetIfInfo, NodeInfo, NodeStatus } from '../../lib/types';
import { openAlerts } from '../../store/events';
import { cabledRails, RANGE_META } from '../shared/live';

export type WallSort = 'default' | 'name' | 'status' | 'util' | 'temp';
export type WallFilterPreset = 'all' | 'issues' | 'online' | 'offline';
export type WallFilter = WallFilterPreset | (string & {});

const WALL_SORTS: readonly WallSort[] = ['default', 'name', 'status', 'util', 'temp'];
const WALL_FILTER_PRESETS: readonly WallFilterPreset[] = ['all', 'issues', 'online', 'offline'];

export function parseWallSort(raw: string | null | undefined): WallSort {
  if (!raw) return 'default';
  const norm = raw.trim().toLowerCase();
  if (norm === 'order') return 'default';
  return WALL_SORTS.includes(norm as WallSort) ? (norm as WallSort) : 'default';
}

export function isWallFilterPreset(x: string): x is WallFilterPreset {
  return WALL_FILTER_PRESETS.includes(x as WallFilterPreset);
}

export function parseWallFilter(raw: string | null | undefined): WallFilter {
  if (!raw) return 'all';
  const trimmed = raw.trim();
  if (!trimmed) return 'all';
  const lower = trimmed.toLowerCase();
  if (isWallFilterPreset(lower)) return lower;
  return trimmed;
}

export interface WallNodeSummary {
  id: string;
  hostname?: string | null;
  status: NodeStatus | undefined;
  display: Status;
  util: number | null;
  temp: number | null;
}

const STATUS_RANK: Record<Status, number> = {
  critical: 0,
  error: 1,
  offline: 2,
  warning: 3,
  stale: 4,
  setup: 5,
  connecting: 6,
  unknown: 7,
  healthy: 8,
};

function matchesFilter(node: WallNodeSummary, filter: WallFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'issues') return node.display !== 'healthy';
  if (filter === 'online') return node.status === 'online';
  if (filter === 'offline') return node.status === 'offline' || node.status === 'error' || node.status === 'stale';
  const q = filter.toLowerCase();
  return node.id.toLowerCase().includes(q) || (node.hostname?.toLowerCase().includes(q) ?? false);
}

/** Filter and sort node IDs for the wall grid while keeping tie-breakers deterministic on cluster order. */
export function selectWallNodes(
  order: readonly string[],
  sort: WallSort,
  filter: WallFilter,
  getSummary: (id: string) => WallNodeSummary,
): string[] {
  const indexed = order.map((id, idx) => ({ idx, summary: getSummary(id) })).filter(({ summary }) => matchesFilter(summary, filter));
  if (sort === 'default') return indexed.map((x) => x.summary.id);
  indexed.sort((a, b) => {
    if (sort === 'name') return a.summary.id.localeCompare(b.summary.id) || a.idx - b.idx;
    if (sort === 'status') {
      const diff = STATUS_RANK[a.summary.display] - STATUS_RANK[b.summary.display];
      return diff !== 0 ? diff : a.idx - b.idx;
    }
    const av = sort === 'util' ? a.summary.util : a.summary.temp;
    const bv = sort === 'util' ? b.summary.util : b.summary.temp;
    if (av === null && bv === null) return a.idx - b.idx;
    if (av === null) return 1;
    if (bv === null) return -1;
    const diff = bv - av;
    return diff !== 0 ? diff : a.idx - b.idx;
  });
  return indexed.map((x) => x.summary.id);
}

/** Sparkline window and accessible phrase for a wall tile's range. Live/5m keep the 5-minute wall sparkline default. */
export function wallSparkRange(range: TimeRange): { windowS: number; phrase: string } {
  if (range === 'live' || range === '5m') return { windowS: 300, phrase: 'last 5 minutes' };
  return { windowS: RANGE_META[range].windowS, phrase: RANGE_META[range].title.toLowerCase() };
}

/** Columns for N node tiles: one row up to 3 nodes, then a balanced grid (4 -> 2x2, 5-6 -> 3x2, 7-9 -> 3x3). */
export function wallColumns(n: number): number {
  if (n <= 3) return Math.max(1, n);
  if (n === 4) return 2;
  return n <= 9 ? 3 : 4;
}

/** Interconnect rails cabled to another node (as on the overview); spare ports, LAN, virtual and wireless are not part of
 *  the wall story. Empty: the node has no direct link. */
export function interconnectNames(net: readonly NetIfInfo[] | null | undefined): string[] {
  return cabledRails({ net: (net ?? []) as NetIfInfo[] } as NodeInfo).map((n) => n.name);
}

/**
 * rx + tx bytes/s summed over the interconnect interfaces, or null when none report. Reads flattened keys (the
 * LiveStore rings also hold history seeded on connect, so a node that is already stale still shows its last value).
 */
export function cx7Throughput(get: (key: string) => number | null, names: readonly string[]): number | null {
  let sum: number | null = null;
  for (const n of names) {
    for (const dir of ['rx_bps', 'tx_bps']) {
      const v = get(`net.${n}.${dir}`);
      if (v !== null) sum = (sum ?? 0) + v;
    }
  }
  return sum;
}

const RANK = { critical: 0, warning: 1, info: 2 } as const;

/** Alerts worth showing across a room: open warning/critical, worst first, newest first. */
export function tickerAlerts(events: readonly Event[]): Event[] {
  return openAlerts(events).sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.ts - a.ts || b.id - a.id);
}

/** Fixed Gb/s, so the width never hops through b/s, kb/s and Mb/s; a trickle that rounds to zero (control traffic,
 *  an NCCL bootstrap) reads "<0.01 Gb/s", never the "0.00" of a dead link. Input is bytes/s. */
export const gbpsParts: Formatter = (n) => (n > 0 && n * 8 < 5e6 ? { value: '<0.01', unit: 'Gb/s' } : bitrateParts(n, 'Gb/s'));
