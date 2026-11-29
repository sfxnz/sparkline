import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Banner, ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { ConfirmDialog } from '../../design/components/Dialog';
import { Panel } from '../../design/components/Panel';
import { nodeDisplayStatus, statusLabel } from '../../design/components/StatusPill';
import { api, problemOf } from '../../lib/api';
import { isNewNode } from '../../lib/onboarding';
import type { Problem } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { historyCache } from '../../store/history';
import { RETENTION } from './model';
import { SettingRow } from './parts';

type Result = { node: string; ok: true; demo: boolean } | { node: string; ok: false; problem: Problem };

/** The consequences, stated plainly, for the confirmation dialog. */
export function clearConsequences(node: string): string[] {
  return [`Delete all stored history for ${node} (${RETENTION}).`, 'Leave live data unaffected.', 'Be permanent. This cannot be undone.'];
}

const isReachable = (st: string | undefined) => st === 'online' || st === 'stale';

export function DataSection() {
  const order = useCluster((s) => s.order);
  const nodes = useCluster((s) => s.nodes);
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, Result>>({});

  const targetReachable = target !== null && isReachable(nodes[target]?.status);
  const dialogOpen = target !== null && (busy || targetReachable);

  const dismissResult = (node: string) => {
    setResults((prev) => {
      if (!(node in prev)) return prev;
      return Object.fromEntries(Object.entries(prev).filter(([k]) => k !== node));
    });
  };

  const clear = async (node: string) => {
    setBusy(true);
    try {
      const r = await api.clearHistory(node);
      historyCache.clear(); // charts must not show the deleted ranges from cache
      setResults((prev) => ({ ...prev, [node]: { node, ok: true, demo: r.demo === true } }));
    } catch (e) {
      setResults((prev) => ({ ...prev, [node]: { node, ok: false, problem: problemOf(e, `clear the history of ${node}`) } }));
    } finally {
      setBusy(false);
      setTarget(null);
    }
  };

  return (
    <Panel title="Data" subtitle="Each node’s agent keeps its own history on disk. Clearing it frees that space and resets charts for 5m–7d.">
      <div className="set-rows">
        {order.length === 0 ? <p className="t-callout t-secondary">No nodes are configured yet.</p> : null}
        {order.map((id) => {
          const st = nodes[id]?.status;
          const reachable = isReachable(st);
          // A node that has never answered has no history: nothing to clear, so no button, not a dimmed one.
          const fresh = isNewNode(nodes[id]);
          const r = results[id] ?? null;
          return (
            <div key={id} className="set-node">
              <SettingRow
                id={`set-clear-${id}`}
                title={id}
                description={reachable ? `Stored history: ${RETENTION}.` : fresh ? `${id} has not connected yet. It has no history to clear.` : `${id} is ${st ? statusLabel(nodeDisplayStatus(st)).toLowerCase() : 'not connected'}. Its history can be cleared once the agent is reachable.`}
              >
                {fresh ? null : (
                  <Button variant="destructive" size="sm" icon={<Trash2 />} disabled={!reachable || busy} onClick={() => { setTarget(id); }} aria-label={`Clear history for ${id}…`} aria-describedby={`set-clear-${id}-desc`}>
                    Clear history…
                  </Button>
                )}
              </SettingRow>
              {r ? (
                r.ok ? (
                  <Banner
                    tone={r.demo ? 'stale' : 'ok'}
                    title={r.demo ? `Demo mode: nothing was deleted on ${id}` : `History cleared on ${id}`}
                    text={r.demo ? 'The simulated nodes have no stored history to delete. On real agents this removes the SQLite rollups.' : 'Charts for 5m to 7d start filling again from now. Live data was not affected.'}
                    action={<Button size="sm" variant="ghost" onClick={() => { dismissResult(id); }}>Dismiss</Button>}
                  />
                ) : (
                  <ProblemBanner
                    problem={r.problem}
                    action={<Button size="sm" variant="ghost" onClick={() => { dismissResult(id); }}>Dismiss</Button>}
                  />
                )
              ) : null}
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={dialogOpen}
        title={`Clear history for ${target ?? ''}?`}
        consequences={target ? clearConsequences(target) : []}
        confirmLabel="Clear history"
        destructive
        confirmPhrase={target ?? undefined}
        busy={busy}
        onCancel={() => { if (!busy) setTarget(null); }}
        onConfirm={() => { if (target) void clear(target); }}
      />
    </Panel>
  );
}
