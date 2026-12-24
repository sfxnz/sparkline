import { lazy } from 'react';

export const NODE_TABS = [
  { id: 'summary', label: 'Summary' },
  { id: 'gpu', label: 'GPU' },
  { id: 'memory', label: 'Memory' },
  { id: 'cpu', label: 'CPU' },
  { id: 'network', label: 'Network' },
  { id: 'storage', label: 'Storage' },
  { id: 'thermals', label: 'Thermals & Power' },
  { id: 'processes', label: 'Processes' },
] as const;
export type NodeTab = (typeof NODE_TABS)[number]['id'];

export const isNodeTab = (x: string | undefined): x is NodeTab => NODE_TABS.some((t) => t.id === x);

export const paths = {
  overview: '/',
  node: (id: string, tab?: NodeTab) => `/node/${encodeURIComponent(id)}${tab && tab !== 'summary' ? `/${tab}` : ''}`,
  alerts: '/alerts',
  benchmarks: '/benchmarks',
  recommendations: '/recommendations',
  fit: '/fit',
  recipes: '/recipes',
  settings: '/settings',
  wall: '/wall',
  login: '/login',
};

/** Safe URI component decode that returns the raw segment instead of throwing URIError on malformed URLs. */
export function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Extract the encoded node id segment from `/node/:id/...`, if present. */
export function parseNodeId(location: string): string | undefined {
  return /^\/node\/([^/]+)/.exec(location)?.[1];
}

/** Exact match for a node's sidebar entry (`/node/spark1` or `/node/spark1/...`, never `/node/spark10`). */
export function isNodeRouteActive(location: string, id: string): boolean {
  const base = `/node/${encodeURIComponent(id)}`;
  return location === base || location.startsWith(`${base}/`);
}

/** Page identity key for transitions & scroll-to-top: keeps node tabs and benchmark sub-routes mounted together. */
export function pageKey(location: string): string {
  const node = parseNodeId(location);
  if (node) return `/node/${node}`;
  if (location.startsWith('/benchmarks')) return '/benchmarks';
  return location;
}

let savedReturnPath: string | null = null;

/** Remember an in-app path to return to after re-authenticating (ignores /login and protocol-relative URLs). */
export function saveReturnPath(path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || path === paths.login || path.startsWith(`${paths.login}?`)) return;
  savedReturnPath = path;
}

export function takeReturnPath(): string | null {
  const next = savedReturnPath;
  savedReturnPath = null;
  return next;
}

/** The benchmark suite is its own chunk. So are the pages the first paint never needs (the startup bundle stays
 *  lean: overview, node shell and the stream plumbing). */
export const Benchmarks = lazy(() => import('../views/Benchmarks'));
export const BenchmarkCard = lazy(() => import('../views/bench/BenchmarkCardPage'));
export const Recommendations = lazy(() => import('../views/Recommendations'));
export const Recipes = lazy(() => import('../views/Recipes'));
export const Alerts = lazy(() => import('../views/Alerts'));
export const Fit = lazy(() => import('../views/Fit'));
export const Settings = lazy(() => import('../views/Settings'));
export const Wall = lazy(() => import('../views/Wall'));
export const Login = lazy(() => import('./Login').then((m) => ({ default: m.Login })));

/** Large title for the toolbar. */
export function pageTitle(location: string): string {
  if (location === '/') return 'Overview';
  const node = parseNodeId(location);
  if (node) return safeDecode(node);
  if (location.startsWith('/alerts')) return 'Alerts';
  if (location.startsWith('/benchmarks')) return 'Benchmarks';
  if (location.startsWith('/recommendations')) return 'Recommendations';
  if (location.startsWith('/fit')) return 'Will it fit?';
  if (location.startsWith('/recipes')) return 'Recipes';
  if (location.startsWith('/settings')) return 'Settings';
  return 'Sparkline';
}

/** Browser tab title: "<page> · Sparkline"; node tabs say which tab ("GPU · spark2 · Sparkline"). */
export function documentTitle(location: string): string {
  const page = location === paths.wall ? 'Wall mode' : location === paths.login ? 'Sign in' : pageTitle(location);
  const tab = /^\/node\/[^/]+\/([^/?#]+)/.exec(location)?.[1];
  const tabLabel = NODE_TABS.find((t) => t.id === tab && t.id !== 'summary')?.label;
  if (page === 'Sparkline') return page;
  return tabLabel ? `${tabLabel} · ${page} · Sparkline` : `${page} · Sparkline`;
}
