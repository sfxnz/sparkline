// Words and derived values for the recipes page. No React, so the tests can call them directly.
import type { Status } from '../../design/components/StatusPill';
import type { Check, PlannedStep, Recipe, Serve, ServeStatus } from '../../lib/types';

export const recipeName = (r: Pick<Recipe, 'name' | 'repo'>) => r.name ?? r.repo;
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

/** Every serve still on a node, and the newest one if it has ended (so a failure stays on screen), newest first. */
export function shownServes(serves: Record<string, Serve>): Serve[] {
  const all = Object.values(serves).sort((a, b) => b.created_ts - a.created_ts);
  return all.filter((s, i) => i === 0 || isActive(s.status));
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
