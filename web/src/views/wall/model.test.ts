import type { Event, NetIfInfo } from '../../lib/types';
import {
  cx7Throughput,
  gbpsParts,
  interconnectNames,
  parseWallFilter,
  parseWallSort,
  selectWallNodes,
  tickerAlerts,
  wallColumns,
  wallSparkRange,
  type WallNodeSummary,
} from './model';

describe('wall model', () => {
  it('lays tiles out in balanced rows', () => {
    expect([1, 2, 3, 4, 5, 6, 9, 10].map(wallColumns)).toEqual([1, 2, 3, 2, 3, 3, 3, 4]);
    expect(wallColumns(0)).toBe(1);
  });

  it('sums rx+tx over cabled interconnect rails only', () => {
    const net = [
      { name: 'a', role: 'interconnect', peer: 'spark2' },
      { name: 'b', role: 'interconnect', peer: 'spark2' },
      { name: 'spare', role: 'interconnect', peer: null },
      { name: 'lan', role: 'lan' },
      { name: 'docker0', role: 'virtual' },
    ] as NetIfInfo[];
    const names = interconnectNames(net);
    expect(names).toEqual(['a', 'b']);
    const vals: Record<string, number> = { 'net.a.rx_bps': 10, 'net.a.tx_bps': 5, 'net.b.rx_bps': 1, 'net.lan.rx_bps': 1000 };
    expect(cx7Throughput((k) => vals[k] ?? null, names)).toBe(16);
    expect(cx7Throughput(() => null, names)).toBeNull();
    expect(cx7Throughput(() => 1, [])).toBeNull();
  });

  it('ticker shows open warning/critical alerts, worst first', () => {
    const e = (id: number, p: Partial<Event>): Event => ({ id, ts: id, node_id: 'spark1', severity: 'warning', kind: 'alert', rule_id: null, title: '', detail: '', metric: null, value: null, resolved_ts: null, acked: false, ...p });
    expect(tickerAlerts([e(1, {}), e(2, { severity: 'info' }), e(3, { severity: 'critical' }), e(4, { resolved_ts: 9 })]).map((x) => x.id)).toEqual([3, 1]);
  });

  it('parses sort and filter URL params safely', () => {
    expect(parseWallSort(null)).toBe('default');
    expect(parseWallSort('order')).toBe('default');
    expect(parseWallSort('STATUS')).toBe('status');
    expect(parseWallSort('bogus')).toBe('default');

    expect(parseWallFilter(null)).toBe('all');
    expect(parseWallFilter('  ')).toBe('all');
    expect(parseWallFilter('ISSUES')).toBe('issues');
    expect(parseWallFilter('spark2')).toBe('spark2');
  });

  it('sorts and filters wall nodes deterministically', () => {
    const map: Record<string, WallNodeSummary> = {
      spark2: { id: 'spark2', hostname: 'dgx-b', status: 'online', display: 'healthy', util: 40, temp: 62 },
      spark1: { id: 'spark1', hostname: 'dgx-a', status: 'online', display: 'warning', util: 90, temp: 84 },
      spark3: { id: 'spark3', hostname: 'dgx-c', status: 'offline', display: 'offline', util: null, temp: null },
    };
    const order = ['spark2', 'spark1', 'spark3'];
    const summary = (id: string): WallNodeSummary =>
      map[id] ?? { id, status: undefined, display: 'unknown', util: null, temp: null };
    expect(selectWallNodes(order, 'default', 'all', summary)).toEqual(['spark2', 'spark1', 'spark3']);
    expect(selectWallNodes(order, 'name', 'all', summary)).toEqual(['spark1', 'spark2', 'spark3']);
    expect(selectWallNodes(order, 'status', 'all', summary)).toEqual(['spark3', 'spark1', 'spark2']);
    expect(selectWallNodes(order, 'util', 'all', summary)).toEqual(['spark1', 'spark2', 'spark3']);
    expect(selectWallNodes(order, 'temp', 'all', summary)).toEqual(['spark1', 'spark2', 'spark3']);
    expect(selectWallNodes(order, 'default', 'issues', summary)).toEqual(['spark1', 'spark3']);
    expect(selectWallNodes(order, 'default', 'online', summary)).toEqual(['spark2', 'spark1']);
    expect(selectWallNodes(order, 'default', 'offline', summary)).toEqual(['spark3']);
    expect(selectWallNodes(order, 'default', 'dgx-b', summary)).toEqual(['spark2']);
  });

  it('maps wall sparkline range phrases and windows', () => {
    expect(wallSparkRange('live')).toEqual({ windowS: 300, phrase: 'last 5 minutes' });
    expect(wallSparkRange('5m')).toEqual({ windowS: 300, phrase: 'last 5 minutes' });
    expect(wallSparkRange('1h')).toEqual({ windowS: 3600, phrase: 'last hour' });
    expect(wallSparkRange('24h')).toEqual({ windowS: 86400, phrase: 'last 24 hours' });
  });
});

describe('gbpsParts', () => {
  it('keeps Gb/s, and never shows a carrying link as 0.00', () => {
    expect(gbpsParts(2.5e9 / 8)).toEqual({ value: '2.50', unit: 'Gb/s' });
    expect(gbpsParts(29e3)).toEqual({ value: '<0.01', unit: 'Gb/s' }); // 29 KB/s of control traffic
    expect(gbpsParts(0)).toEqual({ value: '0.00', unit: 'Gb/s' });
  });
});
