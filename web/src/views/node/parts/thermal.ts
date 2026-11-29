import { nicModel } from '../../../lib/interconnect';
import type { NodeInfo, SensorInfo } from '../../../lib/types';

export type GroupId = 'gpu' | 'soc' | 'nvme' | 'nic' | 'other';

export interface Sensor {
  /** Flattened metric key: "gpu0.temp_c" or "temp.<sensor id>". */
  key: string;
  label: string;
  /** Limit the headroom is measured against, and what it is called. */
  limit: number | null;
  limitLabel: string;
  /** A second, harder limit drawn on the chart (GPU shutdown). */
  hardLimit: number | null;
}

export interface SensorGroup {
  id: GroupId;
  title: string;
  sensors: Sensor[];
}

const GROUPS: readonly { id: GroupId; title: string }[] = [
  { id: 'gpu', title: 'GPU' },
  { id: 'soc', title: 'SoC · ACPI zones' },
  { id: 'nvme', title: 'NVMe' },
  { id: 'nic', title: 'Network' },
  { id: 'other', title: 'Other sensors' },
];

const groupOf = (s: SensorInfo): GroupId => (s.group === 'soc' || s.group === 'nvme' || s.group === 'nic' ? s.group : s.group === 'gpu' ? 'gpu' : 'other');

/** Title for the NIC sensor group: the node's interconnect NIC model, else a model shared by the NIC sensor labels
 *  (e.g. "ConnectX-7 ASIC" -> "ConnectX-7"), else "Network". */
function nicGroupTitle(info: NodeInfo, sensors: readonly Sensor[]): string {
  const model = nicModel(info.net);
  if (model) return model;
  const firstWords = new Set(sensors.map((s) => s.label.trim().split(/\s+/)[0] ?? '').filter(Boolean));
  const [only] = firstWords;
  if (firstWords.size === 1 && only && /ConnectX|E8\d\d|BlueField/i.test(only)) return only;
  return 'Network';
}

/** Sensors by group in display order (GPU first), empty groups dropped. GPU temperatures come from NodeInfo.gpus. */
export function buildGroups(info: NodeInfo | null | undefined): SensorGroup[] {
  if (!info) return [];
  const by = new Map<GroupId, Sensor[]>(GROUPS.map((g) => [g.id, []]));
  for (const g of info.gpus) {
    by.get('gpu')?.push({
      key: `gpu${g.index}.temp_c`,
      label: info.gpus.length > 1 ? `${g.name} #${g.index}` : g.name,
      limit: g.temp_slowdown_c,
      limitLabel: 'slowdown',
      hardLimit: g.temp_shutdown_c,
    });
  }
  for (const s of info.sensors) {
    by.get(groupOf(s))?.push({ key: `temp.${s.id}`, label: s.label, limit: s.crit_c, limitLabel: 'critical', hardLimit: null });
  }
  return GROUPS.map((g) => {
    const sensors = by.get(g.id) ?? [];
    const title = g.id === 'nic' && sensors.length ? nicGroupTitle(info, sensors) : g.title;
    return { id: g.id, title, sensors };
  }).filter((g) => g.sensors.length > 0);
}

/** Reads the latest value of a metric key (from the LiveStore, which also holds seeded history). */
export type Reader = (key: string) => number | null;

/** The hottest current reading across groups, for the header. */
export function hottest(groups: readonly SensorGroup[], read: Reader): { label: string; c: number } | null {
  let best: { label: string; c: number } | null = null;
  for (const g of groups)
    for (const s of g.sensors) {
      const c = read(s.key);
      if (c != null && (best === null || c > best.c)) best = { label: s.label, c };
    }
  return best;
}

/** Charts use at most four series (the palette has four colours, never cycled): the hottest four at selection time. */
export const MAX_CHART_SERIES = 4;
export function chartSensors(group: SensorGroup, read: Reader): Sensor[] {
  if (group.sensors.length <= MAX_CHART_SERIES) return group.sensors;
  const scored = group.sensors.map((s, i) => ({ s, i, c: read(s.key) ?? -Infinity }));
  return scored
    .sort((a, b) => b.c - a.c || a.i - b.i)
    .slice(0, MAX_CHART_SERIES)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.s);
}

/** Min and max of a numeric window, nulls ignored. */
export function minMax(values: ArrayLike<number | null>): { min: number | null; max: number | null } {
  let min: number | null = null;
  let max: number | null = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null || Number.isNaN(v)) continue;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
  }
  return { min, max };
}

/** Legend labels without a first word every sensor in the group shares ("ACPI zone 2" -> "Zone 2"). */
export function shortLabels(labels: readonly string[]): string[] {
  const first = labels.map((l) => l.split(' ')[0] ?? '');
  const shared = labels.length > 1 && first.every((w) => w === first[0]) && labels.every((l) => l.includes(' '));
  if (!shared) return [...labels];
  return labels.map((l) => {
    const rest = l.slice(l.indexOf(' ') + 1);
    return rest.charAt(0).toUpperCase() + rest.slice(1);
  });
}
