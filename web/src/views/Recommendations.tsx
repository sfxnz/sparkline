import { Lightbulb } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useLocation, useSearch } from 'wouter';
import { ConfirmDialog } from '../design/components/Dialog';
import { EmptyState } from '../design/components/EmptyState';
import { Button } from '../design/components/Button';
import { Panel } from '../design/components/Panel';
import { ProblemState } from '../design/components/ProblemState';
import { SegmentedControl, type Segment } from '../design/components/SegmentedControl';
import { Select } from '../design/components/Select';
import { updateSearchParams } from '../lib/prefs';
import type { NodeRecState, Recommendation } from '../lib/types';
import { useCluster } from '../store/cluster';
import { RowsSkeleton } from './placeholders';
import {
  actionFor,
  batchConfirmCopy,
  byHandNote,
  confirmCopy,
  isRecGoal,
  leadWithRecommended,
  matchesStatusFilter,
  nodeOrder,
  nodeRows,
  parseRecStatusFilter,
  standing,
  type RecCategoryFilter,
  type RecStatusFilter,
  type Verb,
} from './recommend/model';
import { RecCard, type AskBatchHandler, type AskHandler } from './recommend/RecCard';
import { useRecommendations } from './recommend/useRecommendations';
import './recommend/recommend.css';
import './views.css';

type AskTarget =
  | { kind: 'single'; recId: string; node: string; verb: Verb }
  | { kind: 'batch'; recId: string };

type LiveAsk =
  | { kind: 'single'; rec: Recommendation; node: string; item: NodeRecState; verb: Verb }
  | { kind: 'batch'; rec: Recommendation; targets: { node: string; item: NodeRecState }[] };

const STATUS_OPTIONS: readonly Segment<RecStatusFilter>[] = [
  { value: 'all', label: 'All' },
  { value: 'needs-action', label: 'Needs action' },
  { value: 'applied', label: 'Applied' },
];

const CATEGORY_OPTIONS: readonly { value: RecCategoryFilter; label: string }[] = [
  { value: 'all', label: 'All categories' },
  { value: 'cooler', label: 'Cooler' },
  { value: 'quieter', label: 'Quieter' },
  { value: 'roomier', label: 'Roomier' },
  { value: 'faster', label: 'Faster' },
];

function Confirm({ ask, onCancel, onConfirm }: { ask: LiveAsk; onCancel: () => void; onConfirm: () => void }) {
  const { commands, ...copy } =
    ask.kind === 'single'
      ? confirmCopy(ask.rec, ask.node, ask.verb)
      : batchConfirmCopy(ask.rec, ask.targets.map((t) => t.node));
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
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const nodeParam = params.get('node')?.trim() ?? '';
  const categoryParam = params.get('category')?.trim() ?? '';
  const statusParam = params.get('status')?.trim() ?? '';

  const nodeFilter = nodeParam || 'all';
  const categoryFilter: RecCategoryFilter = isRecGoal(categoryParam) ? categoryParam : 'all';
  const statusFilter: RecStatusFilter = parseRecStatusFilter(statusParam);

  const syncFilters = useCallback(
    (patch: { node?: string | null; category?: string | null; status?: string | null }) => {
      const nextSearch = updateSearchParams(patch, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [navigate, pathname, search],
  );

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
              const allRows = nodeRows(view, nodes, rec);
              const rows = nodeFilter !== 'all' ? allRows.filter((r) => r.node === nodeFilter) : allRows;
              return { rec, rows, standing: standing(rows) };
            }),
          )
        : [],
    [view, nodes, nodeFilter],
  );
  const filteredCards = useMemo(
    () =>
      cards.filter((c) => {
        if (categoryFilter !== 'all' && c.rec.goal !== categoryFilter) return false;
        return matchesStatusFilter(c.standing, c.rows, statusFilter);
      }),
    [cards, categoryFilter, statusFilter],
  );
  const waiting = useMemo(() => cards.filter((c) => c.standing === 'recommended').length, [cards]);
  const hasFilters = nodeFilter !== 'all' || categoryFilter !== 'all' || statusFilter !== 'all';

  const onAsk: AskHandler = useCallback((recId, node, verb) => {
    setAsk({ kind: 'single', recId, node, verb });
  }, []);

  const onAskAll: AskBatchHandler = useCallback((recId) => {
    setAsk({ kind: 'batch', recId });
  }, []);

  // Resolve Confirm against live card/row data so a 15s poll never leaves Confirm holding a stale item snapshot.
  const liveAsk = useMemo<LiveAsk | null>(() => {
    if (!ask) return null;
    const card = cards.find((c) => c.rec.id === ask.recId);
    if (!card) return null;
    if (ask.kind === 'single') {
      const row = card.rows.find((r) => r.node === ask.node);
      if (!row?.item || actionFor(card.rec, row) !== ask.verb) return null;
      return { kind: 'single', rec: card.rec, node: ask.node, item: row.item, verb: ask.verb };
    }
    const targets = card.rows
      .filter((r): r is typeof r & { item: NodeRecState } => Boolean(r.item) && actionFor(card.rec, r) === 'apply')
      .map((r) => ({ node: r.node, item: r.item }));
    return targets.length > 0 ? { kind: 'batch', rec: card.rec, targets } : null;
  }, [ask, cards]);

  if (load.state === 'loading') {
    return (
      <div className="view view--narrow">
        <h1 className="visually-hidden">Recommendations</h1>
        <Panel title="Loading…" busy>
          <RowsSkeleton rows={4} />
        </Panel>
      </div>
    );
  }
  if (load.state === 'error') {
    return (
      <div className="view view--narrow">
        <h1 className="visually-hidden">Recommendations</h1>
        <Panel label="Recommendations">
          <ProblemState message={load.problem.message} cause={load.problem.cause} fix={load.problem.fix} onRetry={reload} />
        </Panel>
      </div>
    );
  }

  if (cards.length === 0) {
    return (
      <div className="view view--narrow">
        <h1 className="visually-hidden">Recommendations</h1>
        <Panel label="Recommendations">
          <EmptyState icon={Lightbulb} title="No recommendations">
            This release of Sparkline ships no recommended settings.
          </EmptyState>
        </Panel>
      </div>
    );
  }

  const nodeOptions = nodeFilter !== 'all' && !nodes.includes(nodeFilter) ? [...nodes, nodeFilter] : nodes;

  return (
    <div className="view view--narrow">
      <h1 className="visually-hidden">Recommendations</h1>
      <p className="rec-lead">
        {waiting > 0
          ? `${waiting} of ${cards.length} settings ${waiting === 1 ? 'has' : 'have'} something to apply on your nodes.`
          : 'Nothing here is waiting to be applied on the nodes that answered.'}{' '}
        These are settings that DGX Spark owners recommend to each other. Each one says whether Sparkline has measured it.
      </p>

      <div className="rec-filters" role="region" aria-label="Filter recommendations">
        <SegmentedControl
          label="Status"
          size="sm"
          options={STATUS_OPTIONS}
          value={statusFilter}
          onChange={(v) => { syncFilters({ status: v === 'all' ? null : v }); }}
        />
        <div className="rec-filters__selects">
          <Select
            aria-label="Filter by category"
            size="sm"
            value={categoryFilter}
            onChange={(e) => {
              const v = e.target.value;
              syncFilters({ category: v === 'all' ? null : v });
            }}
          >
            {CATEGORY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
          <Select
            aria-label="Filter by node"
            size="sm"
            value={nodeFilter}
            onChange={(e) => {
              const v = e.target.value;
              syncFilters({ node: v === 'all' ? null : v });
            }}
          >
            <option value="all">All nodes</option>
            {nodeOptions.map((n) => <option key={n} value={n}>{n}</option>)}
          </Select>
        </div>
      </div>

      {filteredCards.length ? (
        filteredCards.map(({ rec, rows, standing: s }) => (
          <RecCard
            key={rec.id}
            rec={rec}
            rows={rows}
            standing={s}
            statuses={statuses}
            focusNode={nodeFilter !== 'all' ? nodeFilter : null}
            onAsk={onAsk}
            onAskAll={onAskAll}
            onDismissError={dismissRowError}
          />
        ))
      ) : (
        <Panel label="No matching recommendations">
          <EmptyState
            icon={Lightbulb}
            title="No matching recommendations"
            action={
              hasFilters ? (
                <Button size="sm" variant="secondary" onClick={() => { syncFilters({ node: null, category: null, status: null }); }}>
                  Clear filters
                </Button>
              ) : undefined
            }
          >
            Try switching the status, category, or node filter.
          </EmptyState>
        </Panel>
      )}

      {liveAsk ? (
        <Confirm
          ask={liveAsk}
          onCancel={() => { setAsk(null); }}
          onConfirm={() => {
            setAsk(null);
            if (liveAsk.kind === 'single') {
              void change(liveAsk.rec, liveAsk.node, liveAsk.item, liveAsk.verb);
            } else {
              for (const t of liveAsk.targets) {
                void change(liveAsk.rec, t.node, t.item, 'apply');
              }
            }
          }}
        />
      ) : null}
    </div>
  );
}
