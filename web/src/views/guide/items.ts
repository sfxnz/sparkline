// The getting-started guide, as data. One row per thing Sparkline can do, each a link into the real feature.
//
// To add a feature to the guide, add one object to GUIDE_ITEMS and nothing else: the panel, the one-line strip, the
// sidebar count and the phone chip all draw from this table. A group with no rows is not drawn.
//
// Opening an exploratory row completes it. Setup tasks marked stateOnly need evidence from the console.
import { Bell, BookOpen, ChartLine, Gauge, Layers, Lightbulb, Scale, Server, Star, type LucideIcon } from 'lucide-react';
import { paths } from '../../app/routes';
import { isNewNode, needsSetup } from '../../lib/onboarding';
import type { GuideFacts, NodeState } from '../../lib/types';
import { listNodes } from '../shared/live';

/** What the rows are derived from. Every field is something the console or a node reported: nothing here is stored
 *  by the guide except `seen` (Onboarding.seen on the console). */
export interface GuideContext {
  nodes: readonly Pick<NodeState, 'node_id' | 'status' | 'first_seen'>[];
  /** Model servers the agents found: the node and the name the node's card gives it (its model, or its port). */
  servers: readonly { node: string; name: string }[];
  /** Accepted notification tests and saved benchmark outcomes. null while loading. */
  facts: GuideFacts | null;
  /** Ids of the rows the person has opened. */
  seen: ReadonlySet<string>;
}

/** What a row asks of the person. Drawn in this order. */
export const GUIDE_GROUPS = [
  { id: 'setup', label: 'Set up' },
  { id: 'measure', label: 'Measure' },
  { id: 'try', label: 'Try it' },
] as const;
export type GuideGroup = (typeof GUIDE_GROUPS)[number]['id'];

export interface GuideItem {
  /** Stable, kebab-case. Stored in Onboarding.seen when the person opens the row. */
  id: string;
  group: GuideGroup;
  title: string;
  /** One line. A function when the cluster's own state says it better ("vLLM on spark1"). */
  blurb: string | ((ctx: GuideContext) => string);
  icon: LucideIcon;
  /** A real route. null: there is nothing to open, and the row is drawn as a line, not as a link. */
  to: (ctx: GuideContext) => string | null;
  /** What the cluster's own state shows. The row is done when this says so, or once the person has opened it. */
  done?: (ctx: GuideContext) => boolean;
  /** Done only when `done` says so: the row asks for something to happen (every node answers), and looking at its
   *  page does not make it so. */
  stateOnly?: boolean;
  /** A short fact from the cluster, shown beside the title ("1 found"). */
  tag?: (ctx: GuideContext) => string | null;
}

export const GUIDE_ITEMS: readonly GuideItem[] = [
  {
    id: 'connect-nodes',
    group: 'setup',
    title: 'Connect your nodes',
    icon: Server,
    stateOnly: true,
    done: ({ nodes }) => nodes.length > 0 && !nodes.some(isNewNode),
    tag: ({ nodes }) => {
      const live = nodes.filter((n) => !isNewNode(n)).length;
      return nodes.length > 1 && live < nodes.length ? `${String(live)} of ${String(nodes.length)}` : null;
    },
    blurb: ({ nodes }) => {
      const waiting = nodes.filter(isNewNode).map((n) => n.node_id);
      if (!waiting.length) return nodes.length === 1 ? `${nodes[0]?.node_id ?? 'Your node'} is live. More nodes go in \`console.toml\`.` : `All ${String(nodes.length)} nodes are live.`;
      const stuck = nodes.filter(needsSetup).map((n) => n.node_id);
      if (!stuck.length) return `Waiting for the first reading from ${listNodes(waiting)}.`;
      return `Waiting for ${listNodes(stuck)}. ${stuck.length === 1 ? 'Its card says' : 'Their cards say'} what to do.`;
    },
    // The node that needs something. Once every node has answered there is none, and the nodes are on the page the
    // guide is on.
    to: ({ nodes }) => {
      const first = nodes.find(needsSetup) ?? nodes.find(isNewNode);
      return first ? paths.node(first.node_id) : null;
    },
  },
  {
    id: 'notifications',
    group: 'setup',
    title: 'Alerts on your phone',
    icon: Bell,
    stateOnly: true,
    done: ({ facts }) => !!facts?.tested_channels,
    tag: ({ facts }) => facts?.tested_channels ? `${facts.tested_channels} tested` : null,
    blurb: ({ facts }) => facts?.tested_channels
      ? 'A channel accepted a test notification. Open its latest delivery status.'
      : facts?.notify_channels
        ? 'Select Send test on a channel. This step completes when the channel accepts it.'
        : 'Add ntfy, Discord, Slack or a webhook, then send a test notification.',
    to: () => `${paths.alerts}#notifications`,
  },
  {
    id: 'model-servers',
    group: 'measure',
    title: 'Model servers',
    icon: Layers,
    done: ({ servers }) => servers.length > 0,
    tag: ({ servers }) => (servers.length ? `${String(servers.length)} found` : null),
    blurb: ({ servers }) => {
      const [first] = servers;
      if (!first) return 'vLLM, llama.cpp and others are found on each node with no setup.';
      const more = servers.length - 1;
      return `${first.name} on ${first.node}${more ? ` and ${String(more)} more` : ''}. Requests and speed are on the node’s page.`;
    },
    // The panel on the node's page, not the top of the page: the node with a server, else one that has answered.
    to: ({ servers, nodes }) => {
      const node = servers[0]?.node ?? nodes.find((n) => !isNewNode(n))?.node_id ?? nodes[0]?.node_id;
      return node ? `${paths.node(node)}#model-servers` : paths.overview;
    },
  },
  {
    id: 'prometheus',
    group: 'setup',
    title: 'Prometheus export',
    icon: ChartLine,
    blurb: 'Every reading is already at `/metrics`. Point Prometheus or Grafana at it.',
    to: () => `${paths.settings}#prometheus`,
  },
  {
    id: 'benchmarks',
    group: 'measure',
    title: 'Benchmarks',
    icon: Gauge,
    stateOnly: true,
    done: ({ facts }) => !!facts?.success_id,
    blurb: ({ facts }) => facts?.success_id
      ? 'A benchmark succeeded. Compare results or run another test.'
      : 'Complete a benchmark. Try LLM inference to measure response times and speed.',
    to: () => paths.benchmarks,
  },
  {
    id: 'baseline',
    group: 'measure',
    title: 'Save a baseline',
    icon: Star,
    stateOnly: true,
    done: ({ facts }) => !!facts?.baseline_id,
    blurb: ({ facts }) => facts?.baseline_id
      ? 'Review your saved baseline. Sparkline checks comparable runs for regressions.'
      : 'Open a successful result and choose Set as baseline to catch slowdowns.',
    to: ({ facts }) => {
      const id = facts?.baseline_id ?? facts?.success_id;
      return id ? `${paths.benchmarks}/runs/${encodeURIComponent(id)}#benchmark-results` : paths.benchmarks;
    },
  },
  {
    id: 'fit',
    group: 'try',
    title: 'Will it fit?',
    icon: Scale,
    blurb: 'Check whether a model fits each node’s free memory before you download it.',
    to: () => paths.fit,
  },
  {
    id: 'recommendations',
    group: 'try',
    title: 'Recommendations',
    icon: Lightbulb,
    blurb: 'Community settings for a cooler, quieter or roomier Spark, checked against each node.',
    to: () => paths.recommendations,
  },
  {
    id: 'recipes',
    group: 'try',
    title: 'Recipes',
    icon: BookOpen,
    blurb: 'Serve a model recipe on your cluster from a single button.',
    to: () => paths.recipes,
  },
];

export interface GuideRow {
  item: GuideItem;
  done: boolean;
  blurb: string;
  tag: string | null;
  to: string | null;
}

export function guideRow(item: GuideItem, ctx: GuideContext): GuideRow {
  const visited = ctx.seen.has(item.id);
  const done = (item.done?.(ctx) ?? false) || (!item.stateOnly && visited);
  return {
    item,
    done,
    blurb: typeof item.blurb === 'function' ? item.blurb(ctx) : item.blurb,
    tag: item.tag?.(ctx) ?? (visited && !done ? 'Opened' : null),
    to: item.to(ctx),
  };
}

interface GuideSection {
  id: GuideGroup;
  label: string;
  rows: GuideRow[];
}

export interface Guide {
  /** Groups that have rows, in GUIDE_GROUPS order. */
  sections: GuideSection[];
  rows: GuideRow[];
  done: number;
  total: number;
  /** Prefer unexplored steps to asking for the same optional setup action repeatedly. */
  next: GuideRow | null;
}

export function buildGuide(ctx: GuideContext, items: readonly GuideItem[] = GUIDE_ITEMS): Guide {
  const sections = GUIDE_GROUPS.map((g) => ({ ...g, rows: items.filter((i) => i.group === g.id).map((i) => guideRow(i, ctx)) })).filter((s) => s.rows.length > 0);
  const rows = sections.flatMap((s) => s.rows);
  const todo = rows.filter((r) => !r.done);
  const next = todo.find((r) => !ctx.seen.has(r.item.id)) ?? todo[0] ?? null;
  return { sections, rows, done: rows.length - todo.length, total: rows.length, next };
}
