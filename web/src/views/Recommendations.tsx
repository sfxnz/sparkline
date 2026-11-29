import { Lightbulb } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { ConfirmDialog } from '../design/components/Dialog';
import { EmptyState } from '../design/components/EmptyState';
import { Panel } from '../design/components/Panel';
import { ProblemState } from '../design/components/ProblemState';
import type { NodeRecState, Recommendation } from '../lib/types';
import { useCluster } from '../store/cluster';
import { RowsSkeleton } from './placeholders';
import { actionFor, byHandNote, confirmCopy, leadWithRecommended, nodeOrder, nodeRows, standing, type Verb } from './recommend/model';
import { RecCard, type AskHandler } from './recommend/RecCard';
import { useRecommendations } from './recommend/useRecommendations';
import './recommend/recommend.css';
import './views.css';

interface AskTarget {
  recId: string;
  node: string;
  verb: Verb;
}

interface LiveAsk {
  rec: Recommendation;
  node: string;
  item: NodeRecState;
  verb: Verb;
}

function Confirm({ ask, onCancel, onConfirm }: { ask: LiveAsk; onCancel: () => void; onConfirm: () => void }) {
  const { commands, ...copy } = confirmCopy(ask.rec, ask.node, ask.verb);
  return (
    <ConfirmDialog
      open
      {...copy}
      onCancel={onCancel}
      onConfirm={onConfirm}
      details={
        // Focusable so keyboard users can scroll it.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        <div className="rec-confirm" tabIndex={0} role="region" aria-label="Commands and known risks">
          <p className="rec-h">By hand, the same change is these commands</p>
          <p className="rec-manual__note">{byHandNote(ask.rec)}</p>
          <pre className="rec-cmd__pre"><code>{commands.join('\n')}</code></pre>
          <p className="rec-h">Known risks of this setting</p>
          <ul className="rec-list">
            {ask.rec.risks.map((r) => <li key={r}>{r}</li>)}
          </ul>
        </div>
      }
    />
  );
}

/** Recommendations: the settings DGX Spark owners recommend, what each node says about each one, and Apply or Undo
 *  where one click can do it. What is still recommended comes first. */
export default function Recommendations() {
  const { load, reload, rows: statuses, change, dismissRowError } = useRecommendations();
  const order = useCluster((s) => s.order);
  const [ask, setAsk] = useState<AskTarget | null>(null);

  const view = load.state === 'ready' ? load.data : null;
  const nodes = useMemo(() => (view ? nodeOrder(view, order) : []), [view, order]);
  const cards = useMemo(
    () =>
      view
        ? leadWithRecommended(
            view.catalog.map((rec) => {
              const rows = nodeRows(view, nodes, rec);
              return { rec, rows, standing: standing(rows) };
            }),
          )
        : [],
    [view, nodes],
  );
  const waiting = useMemo(() => cards.filter((c) => c.standing === 'recommended').length, [cards]);

  const onAsk: AskHandler = useCallback((recId, node, verb) => {
    setAsk({ recId, node, verb });
  }, []);

  // Resolve Confirm against live card/row data so a 15s poll never leaves Confirm holding a stale item snapshot.
  const liveAsk = useMemo<LiveAsk | null>(() => {
    if (!ask) return null;
    const card = cards.find((c) => c.rec.id === ask.recId);
    if (!card) return null;
    const row = card.rows.find((r) => r.node === ask.node);
    if (!row?.item || actionFor(card.rec, row) !== ask.verb) return null;
    return { rec: card.rec, node: ask.node, item: row.item, verb: ask.verb };
  }, [ask, cards]);

  if (load.state === 'loading') {
    return (
      <div className="view view--narrow">
        <Panel title="Loading…" busy>
          <RowsSkeleton rows={4} />
        </Panel>
      </div>
    );
  }
  if (load.state === 'error') {
    return (
      <div className="view view--narrow">
        <Panel label="Recommendations">
          <ProblemState message={load.problem.message} cause={load.problem.cause} fix={load.problem.fix} onRetry={reload} />
        </Panel>
      </div>
    );
  }

  if (cards.length === 0) {
    return (
      <div className="view view--narrow">
        <Panel label="Recommendations">
          <EmptyState icon={Lightbulb} title="No recommendations">
            This release of Sparkline ships no recommended settings.
          </EmptyState>
        </Panel>
      </div>
    );
  }

  return (
    <div className="view view--narrow">
      <p className="rec-lead">
        {waiting > 0
          ? `${waiting} of ${cards.length} settings ${waiting === 1 ? 'has' : 'have'} something to apply on your nodes.`
          : 'Nothing here is waiting to be applied on the nodes that answered.'}{' '}
        These are settings that DGX Spark owners recommend to each other. Each one says whether Sparkline has measured it.
      </p>
      {cards.map(({ rec, rows, standing: s }) => (
        <RecCard
          key={rec.id}
          rec={rec}
          rows={rows}
          standing={s}
          statuses={statuses}
          onAsk={onAsk}
          onDismissError={dismissRowError}
        />
      ))}
      {liveAsk ? (
        <Confirm
          ask={liveAsk}
          onCancel={() => { setAsk(null); }}
          onConfirm={() => {
            setAsk(null);
            void change(liveAsk.rec, liveAsk.node, liveAsk.item, liveAsk.verb);
          }}
        />
      ) : null}
    </div>
  );
}
