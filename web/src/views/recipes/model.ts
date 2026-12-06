// Words and derived values for the recipes page. No React, so the tests can call them directly.
import type { Status } from '../../design/components/StatusPill';
import type { Check, PlannedStep, Recipe, Serve, ServeStatus } from '../../lib/types';

export const recipeName = (r: Pick<Recipe, 'name' | 'repo'>) => r.name ?? r.repo;

export function recipeFamily(r: Pick<Recipe, 'name' | 'repo' | 'models'>): string {
  const raw = r.models[0]?.split('/').pop() ?? recipeName(r);
  const token = raw.trim().split(/[\s_-]+/)[0];
  return token || 'Other';
}

export function filterRecipes(recipes: readonly Recipe[], q: string, family: string): Recipe[] {
  const needle = q.trim().toLowerCase();
  const fam = family.trim().toLowerCase();
  return recipes.filter((r) => {
    if (fam && fam !== 'all' && recipeFamily(r).toLowerCase() !== fam) return false;
    if (!needle) return true;
    const hay = [recipeName(r), r.owner, r.repo, r.description, r.image ?? '', ...r.models].join(' ').toLowerCase();
    return hay.includes(needle);
  });
}

export function swapAssignmentRank(
  assignments: Readonly<Record<string, number>>,
  targetRank: number,
  nextNode: string,
): Record<string, number> {
  const prevNode = Object.keys(assignments).find((k) => assignments[k] === targetRank);
  if (!prevNode || prevNode === nextNode) return { ...assignments };
  const existingRank = assignments[nextNode];
  if (existingRank !== undefined) {
    return { ...assignments, [prevNode]: existingRank, [nextNode]: targetRank };
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(assignments)) {
    out[k === prevNode ? nextNode : k] = v;
  }
  return out;
}
export const shortSha = (sha: string) => sha.slice(0, 7);
export const commitDate = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
export const rankLabel = (rank: number) => (rank === 0 ? 'Head' : 'Worker');
export const serveDomId = (id: string) => `serve-${id}`;
export const isActive = (s: ServeStatus) => s === 'starting' || s === 'serving' || s === 'stopping';

export const STATUS_LOOK: Record<ServeStatus, { status: Status; label: string }> = {
  starting: { status: 'connecting', label: 'Starting' },
  serving: { status: 'healthy', label: 'Serving' },
  stopping: { status: 'connecting', label: 'Stopping' },
  stopped: { status: 'offline', label: 'Stopped' },
  failed: { status: 'critical', label: 'Failed' },
};

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/**
 * Where the served model answers: the head node, on the recipe's port. The host is the one the console
 * reaches the head on, as a node id need not resolve. A console that reaches the head on loopback shares
 * its machine, so the browser's own host is the head.
 */
export function serveAddress(s: Pick<Serve, 'head' | 'port'>, headUrl?: string): string {
  let host = s.head;
  if (headUrl && URL.canParse(headUrl)) {
    const known = new URL(headUrl).hostname;
    if (known) host = LOOPBACK.test(known) ? window.location.hostname : known;
  }
  return `http://${host}:${s.port}/v1`;
}

/** Every active serve plus the newest ended serve (so a failure stays visible even after a newer serve starts), newest first. */
export function shownServes(serves: Record<string, Serve>): Serve[] {
  const all = Object.values(serves).sort((a, b) => b.created_ts - a.created_ts);
  const newestEndedId = all.find((s) => !isActive(s.status))?.id;
  return all.filter((s) => isActive(s.status) || s.id === newestEndedId);
}

/** Older stopped/failed serves kept inspectable under a disclosure after newer ones take the primary slot. */
export function recentEndedServes(serves: Record<string, Serve>): Serve[] {
  const all = Object.values(serves).sort((a, b) => b.created_ts - a.created_ts);
  const newestEndedId = all.find((s) => !isActive(s.status))?.id;
  return all.filter((s) => !isActive(s.status) && s.id !== newestEndedId).slice(0, 10);
}

const CHECK_LABEL: Record<string, string> = {
  nodes: 'Enough Sparks online',
  serving: 'Serving turned on',
  interconnect: 'Interconnect between the Sparks',
  memory: 'Free memory',
  port: 'Port free on the head',
  busy: 'Nothing else running',
  gated: 'Access to the model',
  disk: 'Free disk space',
};
export const checkLabel = (c: Pick<Check, 'id'>) => CHECK_LABEL[c.id] ?? c.id;

export type CheckLevel = 'block' | 'warning' | 'pass';
export const checkLevel = (c: Pick<Check, 'ok' | 'blocking'>): CheckLevel => (c.ok ? 'pass' : c.blocking ? 'block' : 'warning');

const LEVEL_ORDER: Record<CheckLevel, number> = { block: 0, warning: 1, pass: 2 };
/** What stops the start first, then warnings, then what passed. */
export const sortedChecks = (checks: readonly Check[]) => [...checks].sort((a, b) => LEVEL_ORDER[checkLevel(a)] - LEVEL_ORDER[checkLevel(b)]);

const STEP_LABEL: Record<string, string> = {
  pull: 'Pull the image',
  build: 'Build the image',
  download: 'Download the weights',
  run: 'Start the container',
  ready: 'Wait until the server answers',
};
export const stepLabel = (s: Pick<PlannedStep, 'kind'>) => STEP_LABEL[s.kind] ?? s.kind;

const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);
/** The command as a shell would take it: arguments quoted where needed, one option per line. */
export function commandText(argv: readonly string[]): string {
  if (!argv.length) return '';
  return argv.map(quote).reduce((out, arg) => `${out}${arg.startsWith('-') ? ' \\\n  ' : ' '}${arg}`);
}

/** The newest log lines of a serve; with more than one node each line says which node wrote it. */
export function serveLog(s: Pick<Serve, 'nodes'>): string[] {
  const nodes = Object.values(s.nodes).sort((a, b) => a.rank - b.rank);
  return nodes.flatMap((n) => n.log_tail.map((line) => (nodes.length > 1 ? `[${n.node_id}] ${line}` : line)));
}
