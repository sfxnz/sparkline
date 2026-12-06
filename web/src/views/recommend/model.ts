// What the Recommendations page derives from the console's answer: each setting's rows (one per node), which
// settings lead the page, what a click may do, and the words of the confirmation.
import { andList } from '../../lib/format';
import type { NodeRecState, Problem, RecGoal, Recommendation, RecommendationsView } from '../../lib/types';

export type Verb = 'apply' | 'undo';

/** One node's answer for one setting: what its agent read (`item`), or why there is no answer (`problem`). */
export type NodeRow =
  | { node: string; item: NodeRecState; /** Why this node takes no clicks, with the fix. */ helper: Problem | null }
  | { node: string; item: null; problem: Problem };

/** Nodes in console order; a node the stream has not announced yet goes last. */
export function nodeOrder(view: RecommendationsView, order: readonly string[]): string[] {
  const known = order.filter((id) => id in view.nodes);
  return [...known, ...Object.keys(view.nodes).filter((id) => !known.includes(id))];
}

export function nodeRows(view: RecommendationsView, nodes: readonly string[], rec: Recommendation): NodeRow[] {
  return nodes.map((node) => {
    const answer = view.nodes[node];
    if (!answer) {
      const problem = view.problems[node] ?? { message: `${node} did not answer`, cause: '', fix: '' };
      return { node, item: null, problem };
    }
    // An agent from a release with a shorter catalog does not know this setting.
    const item = answer.items.find((i) => i.id === rec.id) ?? { id: rec.id, state: 'unknown', detail: `The agent on ${node} did not report this setting`, managed: false, last: null };
    return { node, item, helper: answer.one_click };
  });
}

/** recommended: some node has it to apply. done: every node has it. open: neither (not applicable, or not known). */
export type Standing = 'recommended' | 'open' | 'done';

export function standing(rows: readonly NodeRow[]): Standing {
  if (rows.some((r) => r.item?.state === 'not-applied')) return 'recommended';
  return rows.length > 0 && rows.every((r) => r.item?.state === 'applied') ? 'done' : 'open';
}

const RANK: Record<Standing, number> = { recommended: 0, open: 1, done: 2 };

/** Catalog order, with what is still recommended first and what is applied everywhere last. */
export function leadWithRecommended<T extends { standing: Standing }>(cards: readonly T[]): T[] {
  return [...cards].sort((a, b) => RANK[a.standing] - RANK[b.standing]);
}

/** What one click can do on this row, if anything: apply what is recommended, undo what Sparkline applied. */
export function actionFor(rec: Recommendation, row: NodeRow): Verb | null {
  if (!row.item || !rec.one_click || row.helper) return null;
  if (row.item.state === 'not-applied') return 'apply';
  return row.item.state === 'applied' && row.item.managed ? 'undo' : null;
}

/** After a click: the node's state changed, or its helper reported a new failure. */
export function settled(before: NodeRecState, after: NodeRecState | undefined): boolean {
  if (!after) return false;
  return after.state !== before.state || (after.last !== null && !after.last.ok && after.last.ts !== before.last?.ts);
}

export function survivesReboot(rec: Recommendation): string {
  if (rec.persists === 'persistent') return 'Yes. It stays until it is undone.';
  return rec.one_click
    ? 'Not on its own. When Sparkline applies it, Sparkline applies it again at every boot until it is undone.'
    : 'No. It has to be applied again after every reboot.';
}

export function takesEffect(rec: Recommendation): string {
  return rec.takes_effect === 'now' ? 'At once.' : 'At the next restart. Nothing changes until the node is next restarted, and Sparkline does not restart it.';
}

/** Shown with the by-hand commands of a one-click setting: they do not undo a click. The helper records what it
 *  applied, and applies again at boot what a reboot forgets, whatever was typed since. */
export function byHandNote(rec: Recommendation): string | null {
  if (!rec.one_click) return null;
  const record = rec.persists === 'until-reboot' ? 'Sparkline keeps its own record and applies the setting again at every boot.' : 'Sparkline keeps its own record of what it applied.';
  return `These commands are for making the change by hand, without Sparkline. A setting that Sparkline applied must be undone with Undo, not by hand: ${record}`;
}

export type RecStatusFilter = 'all' | 'needs-action' | 'applied';
export type RecCategoryFilter = 'all' | RecGoal;

const REC_GOALS: readonly RecGoal[] = ['cooler', 'quieter', 'roomier', 'faster'];
export const isRecGoal = (v: string | null | undefined): v is RecGoal => REC_GOALS.includes(v as RecGoal);
export const parseRecStatusFilter = (v: string | null | undefined): RecStatusFilter =>
  v === 'needs-action' || v === 'applied' ? v : 'all';

export function matchesStatusFilter(standingValue: Standing, rows: readonly NodeRow[], status: RecStatusFilter): boolean {
  if (status === 'all') return true;
  if (status === 'needs-action') return standingValue === 'recommended';
  return standingValue === 'done' || (!rows.some((r) => r.item?.state === 'not-applied') && rows.some((r) => r.item?.state === 'applied'));
}

/** Confirmation copy for applying one recommendation across multiple nodes at once. */
export function batchConfirmCopy(
  rec: Recommendation,
  nodes: readonly string[],
): { title: string; consequences: string[]; commands: string[]; confirmLabel: string } {
  const reboot =
    rec.persists === 'persistent'
      ? 'The change survives a reboot.'
      : 'The setting is forgotten at a reboot, so Sparkline applies it again at every boot until it is undone.';
  return {
    title: `Apply “${rec.title}” on ${nodes.length} nodes?`,
    consequences: [
      `Change ${andList(nodes)}: Sparkline's root helper on each node applies this setting.`,
      ...(rec.takes_effect === 'next-boot'
        ? [`Take effect only when each node is next restarted: nothing changes until then, and Sparkline does not restart them.`]
        : []),
      reboot,
    ],
    commands: rec.apply,
    confirmLabel: `Apply on ${nodes.length} nodes`,
  };
}

/** The words of the confirmation before a click. The node's root helper runs fixed actions from the release, so
 *  `commands` are the same change by hand, not what runs. */
export function confirmCopy(rec: Recommendation, node: string, verb: Verb): { title: string; consequences: string[]; commands: string[]; confirmLabel: string } {
  const apply = verb === 'apply';
  const reboot =
    rec.persists === 'persistent'
      ? 'The change survives a reboot.'
      : apply
        ? 'The setting is forgotten at a reboot, so Sparkline applies it again at every boot until it is undone.'
        : 'Sparkline stops applying the setting at boot.';
  return {
    title: `${apply ? 'Apply' : 'Undo'} “${rec.title}” on ${node}?`,
    consequences: [
      `Change ${node}: Sparkline's root helper on ${node} ${apply ? 'applies' : 'removes'} this setting.`,
      ...(rec.takes_effect === 'next-boot' ? [`Take effect only when ${node} is next restarted: nothing changes until then, and Sparkline does not restart it.`] : []),
      reboot,
    ],
    commands: apply ? rec.apply : rec.undo,
    confirmLabel: `${apply ? 'Apply' : 'Undo'} on ${node}`,
  };
}
