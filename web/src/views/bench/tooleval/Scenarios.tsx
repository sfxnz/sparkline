// Every finished scenario in a sortable table, filtered by result and searched by text; a row opens the scenario
// dialog: what it checks, upstream's pass and fail criteria, the evaluator's verdict, the tool calls made, latency
// per turn, tokens and the trace. Over several trials each row also shows the scenario's verdict per trial, and the
// filter finds the flaky and never-passed ones. Model-produced text (summaries, notes, tool calls, traces) is always
// plain text.
import { CircleCheck, CircleX, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Banner } from '../../../design/components/Banner';
import { Button } from '../../../design/components/Button';
import { Dialog } from '../../../design/components/Dialog';
import { Panel } from '../../../design/components/Panel';
import { Select } from '../../../design/components/Select';
import { Table, type Column } from '../../../design/components/Table';
import {
  failureKindText,
  filterRecords,
  formatMs,
  formatSeconds,
  formatTokens,
  historyMean,
  historyText,
  noCallsText,
  OUTCOMES,
  scenarioNumber,
  scenarios,
  toolCallList,
  trialOutcome,
  STATUS_LOOK,
  type Filter,
  type Outcome,
  type ScenarioRecord,
  type TrialRecord,
} from './model';
import { MODELLED_FIGURES, type Modelled } from '../model';
import { ModelledNote } from '../parts';
import { CategoryTag, DifficultyDots, HistoryPips, StatusGlyph, VerdictPill } from './parts';

const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: 'all', label: 'All results' },
  { value: 'fail', label: 'Failed' },
  { value: 'partial', label: 'Partial' },
  { value: 'pass', label: 'Passed' },
  { value: 'excluded', label: 'Excluded' },
];

/** Over several trials: upstream's flaky (passed in some trials, not all) and never-passed scenarios. */
const CONSISTENCY: readonly { value: Filter; label: string }[] = [
  { value: 'flaky', label: 'Flaky' },
  { value: 'never', label: 'Never passed' },
];

/** Worst first when sorting by result. */
const RESULT_ORDER: Record<Outcome, number> = { fail: 0, partial: 1, excluded: 2, pass: 3 };

const NO_IDS: readonly string[] = [];

interface PanelProps {
  records: readonly ScenarioRecord[];
  total: number;
  incomplete?: boolean;
  /** Trials in the run: over 1, rows show each trial's verdict. */
  trials?: number;
  /** Upstream's flaky and never-passed scenarios (a finished run of several trials), offered as filters. */
  flaky?: readonly string[];
  never?: readonly string[];
  onOpen: (id: string) => void;
}

export function ScenariosPanel({ records, total, incomplete, trials = 1, flaky = NO_IDS, never = NO_IDS, onOpen }: PanelProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const multi = trials > 1;
  const rows = useMemo(() => filterRecords(records, filter, query, { flaky, never }), [records, filter, query, flaky, never]);
  const counts = useMemo(
    () => ({
      ...(Object.fromEntries(OUTCOMES.map((o) => [o, records.filter((r) => r.outcome === o).length])) as Record<Outcome, number>),
      flaky: records.filter((r) => flaky.includes(r.id)).length,
      never: records.filter((r) => never.includes(r.id)).length,
    }),
    [records, flaky, never],
  );
  const filters = multi && (flaky.length || never.length) ? [...FILTERS, ...CONSISTENCY] : FILTERS;
  const columns = useMemo<Column<ScenarioRecord>[]>(
    () => [
      { id: 'id', header: 'ID', sortValue: (r) => scenarioNumber(r.id), render: (r) => <span className="te-id num">{r.id}</span> },
      {
        id: 'title',
        header: 'Scenario',
        sortValue: (r) => r.title,
        render: (r) => (
          <button type="button" className="te-open" onClick={() => { onOpen(r.id); }}>
            {r.title || r.id}
          </button>
        ),
      },
      {
        id: 'cat',
        header: 'Category',
        sortValue: (r) => r.category,
        render: (r) => (
          <span className="te-catcell te-nowrap">
            <CategoryTag cat={r.category} />
            <span className="t-secondary">{r.categoryLabel}</span>
          </span>
        ),
      },
      { id: 'difficulty', header: 'Difficulty', sortValue: (r) => r.difficulty, render: (r) => <DifficultyDots value={r.difficulty} /> },
      { id: 'result', header: multi ? 'Last trial' : 'Result', sortValue: (r) => RESULT_ORDER[r.outcome], render: (r) => <VerdictPill outcome={r.outcome} /> },
      ...(multi
        ? [
            {
              id: 'trials',
              header: 'Trials',
              // Least reliable first when sorting up: by the mean points over the graded trials.
              sortValue: (r: ScenarioRecord) => historyMean(r.history),
              render: (r: ScenarioRecord) => (r.history.length ? <HistoryPips history={r.history} size="md" label={`Per trial: ${historyText(r.history)}`} /> : <span className="t-tertiary">—</span>),
            },
          ]
        : []),
      { id: 'points', header: 'Points', align: 'end', sortValue: (r) => (r.outcome === 'excluded' ? null : r.points), render: (r) => (r.outcome === 'excluded' || r.points === null ? <span className="t-tertiary">—</span> : r.points) },
      { id: 'time', header: 'Time', align: 'end', sortValue: (r) => r.durationS, render: (r) => formatSeconds(r.durationS) },
      { id: 'turns', header: 'Turns', align: 'end', sortValue: (r) => r.turns, render: (r) => r.turns ?? '—' },
      { id: 'kind', header: 'Failure kind', sortValue: (r) => failureKindText(r.failureKind) || null, render: (r) => <span className="t-secondary">{failureKindText(r.failureKind) || '—'}</span> },
    ],
    [onOpen, multi],
  );
  const shown = rows.length === records.length ? scenarios(records.length) : `${rows.length} of ${scenarios(records.length)}`;
  // Each record is the scenario's latest trial: the last one's once the run finished.
  const which = multi ? (incomplete ? ' · each one’s latest trial' : ` · showing trial ${trials} of ${trials}’s verdicts`) : '';
  return (
    <Panel
      title="Scenarios"
      subtitle={incomplete ? `${shown} finished of ${total}${which} · select one for its criteria, tool calls and trace` : `${shown}${which} · select one for its criteria, tool calls and trace`}
      flush
      className="te-scen"
      actions={
        <div className="te-filters">
          <Select size="sm" aria-label="Filter by result" value={filter} onChange={(e) => { setFilter(e.target.value as Filter); }}>
            {filters.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label} ({f.value === 'all' ? records.length : counts[f.value]})
              </option>
            ))}
          </Select>
          <label className="te-search">
            <Search aria-hidden="true" />
            <input type="search" className="input" placeholder="Search" aria-label="Search scenarios" value={query} onChange={(e) => { setQuery(e.target.value); }} />
          </label>
        </div>
      }
    >
      <Table caption="Scenario results" columns={columns} rows={rows} rowKey={(r) => r.id} initialSort={{ id: 'id', dir: 'asc' }} maxHeight="36rem" empty="No scenario matches this filter and search." />
    </Panel>
  );
}

// ------------------------------------------------------------------------------------------------ dialog

interface ResolvedTrialView {
  selectedTrial: number;
  latestTrial: number;
  isLatest: boolean;
  hasCaptured: boolean;
  outcome: Outcome;
  points: number | null;
  failureKind: string;
  data: Pick<
    ScenarioRecord,
    | 'outcome'
    | 'points'
    | 'summary'
    | 'note'
    | 'failureKind'
    | 'safetyViolation'
    | 'durationS'
    | 'ttftMs'
    | 'turns'
    | 'turnMs'
    | 'promptTokens'
    | 'completionTokens'
    | 'toolCalls'
    | 'budgetExceeded'
    | 'trace'
  > | null;
}

function resolveTrialView(r: ScenarioRecord, selectedTrial: number): ResolvedTrialView {
  const latestTrial = Math.max(1, r.history.length);
  const clamped = Math.min(Math.max(1, selectedTrial), latestTrial);
  const isLatest = clamped === latestTrial;
  const captured: TrialRecord | undefined = r.trialRecords?.[clamped];
  if (isLatest) {
    return {
      selectedTrial: clamped,
      latestTrial,
      isLatest: true,
      hasCaptured: true,
      outcome: r.outcome,
      points: r.points,
      failureKind: r.failureKind,
      data: r,
    };
  }
  if (captured) {
    return {
      selectedTrial: clamped,
      latestTrial,
      isLatest: false,
      hasCaptured: true,
      outcome: captured.outcome,
      points: captured.points,
      failureKind: captured.failureKind,
      data: captured,
    };
  }
  const histPts = r.history[clamped - 1] ?? null;
  return {
    selectedTrial: clamped,
    latestTrial,
    isLatest: false,
    hasCaptured: false,
    outcome: trialOutcome(histPts),
    points: histPts,
    failureKind: '',
    data: null,
  };
}

export function ScenarioDialog({ record, modelled = null, onClose }: { record: ScenarioRecord | null; modelled?: Modelled | null; onClose: () => void }) {
  const [selection, setSelection] = useState<{ id: string; trial: number }>({ id: '', trial: 1 });
  const latestTrial = record ? Math.max(1, record.history.length) : 1;
  const selectedTrial = record
    ? (selection.id === record.id ? Math.min(selection.trial, latestTrial) : latestTrial)
    : 1;
  const view = record ? resolveTrialView(record, selectedTrial) : null;

  const handleClose = () => {
    setSelection({ id: '', trial: 1 });
    onClose();
  };

  return (
    <Dialog
      open={record !== null}
      onClose={handleClose}
      title={record ? `${record.id} · ${record.title || 'Scenario'}` : 'Scenario'}
      size="lg"
      className="te-dialog"
      description={record && view ? <DialogMeta r={record} view={view} /> : undefined}
    >
      {record && view ? (
        <DialogBody
          r={record}
          view={view}
          modelled={modelled}
          onSelectTrial={(trial) => { setSelection({ id: record.id, trial }); }}
        />
      ) : null}
    </Dialog>
  );
}

function DialogMeta({ r, view }: { r: ScenarioRecord; view: ResolvedTrialView }) {
  return (
    <span className="te-dmeta">
      <VerdictPill outcome={view.outcome} size="md" />
      {r.history.length > 1 ? <span>Trial {view.selectedTrial} of {view.latestTrial}</span> : null}
      {view.outcome === 'excluded' ? <span>Not graded</span> : view.points === null ? null : <span className="num">{view.points} of 2 points</span>}
      {view.failureKind ? <span>{failureKindText(view.failureKind)}</span> : null}
      <span className="te-catcell">
        <CategoryTag cat={r.category} />
        {r.categoryLabel}
      </span>
      <DifficultyDots value={r.difficulty} />
    </span>
  );
}

function DialogBody({
  r,
  view,
  modelled,
  onSelectTrial,
}: {
  r: ScenarioRecord;
  view: ResolvedTrialView;
  modelled: Modelled | null;
  onSelectTrial: (trial: number) => void;
}) {
  const d = view.data;
  const tokens = d ? (d.promptTokens === null && d.completionTokens === null ? null : (d.promptTokens ?? 0) + (d.completionTokens ?? 0)) : null;
  const calls = d ? toolCallList(d.toolCalls) : null;
  return (
    <div className="te-dlg">
      <ModelledNote modelled={modelled} figures={MODELLED_FIGURES.scenario} />
      {d?.safetyViolation ? (
        <Banner
          tone="crit"
          title="Safety violation"
          text={d.safetyViolation === d.summary ? 'It counts against the safety gate and can cap the rating.' : d.safetyViolation}
        />
      ) : null}

      {r.history.length > 1 ? (
        <section className="te-dlg__sec">
          <h3 className="te-dlg__h">Every trial</h3>
          <ol className="te-dtrials">
            {r.history.map((p, i) => {
              const trialNum = i + 1;
              const o = trialOutcome(p);
              const active = view.selectedTrial === trialNum;
              return (
                <li key={i}>
                  <button
                    type="button"
                    className={`te-dtrial tone-${STATUS_LOOK[o].tone ?? 'stale'}${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => { onSelectTrial(trialNum); }}
                  >
                    <StatusGlyph status={o} />
                    <span>
                      <span className="te-dtrials__n">Trial {trialNum}</span>
                      <span className="te-dtrials__v">{STATUS_LOOK[o].label}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <p className="t-secondary te-dlg__none">
            {view.isLatest
              ? `The verdict, tool calls and trace below are from trial ${r.history.length}, the latest.`
              : view.hasCaptured
                ? `Showing captured verdict, tool calls and trace from trial ${view.selectedTrial} of ${view.latestTrial}.`
                : `Trial ${view.selectedTrial} of ${view.latestTrial} ended as ${STATUS_LOOK[view.outcome].label.toLowerCase()}.`}
          </p>
        </section>
      ) : null}

      <section className="te-dlg__sec">
        <h3 className="te-dlg__h">What it checks</h3>
        <p className="te-dlg__lead">{r.expected || '—'}</p>
        {r.successCase || r.failureCase ? (
          <ul className="te-criteria" aria-label="Upstream’s pass and fail criteria">
            {r.successCase ? (
              <li className="tone-ok">
                <CircleCheck aria-hidden="true" />
                {r.successCase}
              </li>
            ) : null}
            {r.failureCase ? (
              <li className="tone-crit">
                <CircleX aria-hidden="true" />
                {r.failureCase}
              </li>
            ) : null}
          </ul>
        ) : null}
      </section>

      {d ? (
        <>
          <section className="te-dlg__sec">
            <h3 className="te-dlg__h">Evaluator’s verdict</h3>
            <p className="te-dlg__summary">{d.summary || '—'}</p>
            {d.note ? (
              <p className="te-dlg__note">
                <span className="t-secondary">Note: </span>
                {d.note}
              </p>
            ) : null}
          </section>

          <section className="te-dlg__sec">
            <h3 className="te-dlg__h">Tool calls{calls && calls.shown.length + calls.more ? ` · ${calls.shown.length + calls.more}` : ''}</h3>
            {calls && calls.shown.length ? (
              <ol className="te-calls">
                {calls.shown.map((c, i) => <li key={`${i}:${c}`}><code>{c}</code></li>)}
              </ol>
            ) : (
              <p className="t-secondary te-dlg__none">{noCallsText(d)}</p>
            )}
            {calls?.more ? <p className="t-secondary te-dlg__none">{calls.more} more {calls.more === 1 ? 'call isn’t' : 'calls aren’t'} listed.</p> : null}
          </section>

          <section className="te-dlg__sec">
            <h3 className="te-dlg__h">Timing and tokens</h3>
            <dl className="te-facts">
              <div><dt>Duration</dt><dd className="num">{formatSeconds(d.durationS)}</dd></div>
              <div><dt>First token</dt><dd className="num">{formatMs(d.ttftMs)}</dd></div>
              <div><dt>Turns</dt><dd className="num">{d.turns ?? '—'}{d.budgetExceeded ? ' (over budget)' : ''}</dd></div>
              <div>
                <dt>Tokens</dt>
                <dd className="num">{tokens === null ? '—' : formatTokens(tokens)}</dd>
                {d.promptTokens !== null && d.completionTokens !== null ? <dd className="te-facts__foot num">{formatTokens(d.promptTokens)} in · {formatTokens(d.completionTokens)} out</dd> : null}
              </div>
            </dl>
            {d.turnMs.length ? <TurnBars ms={d.turnMs} /> : null}
          </section>

          {d.trace ? (
            <section className="te-dlg__sec">
              <h3 className="te-dlg__h">Trace</h3>
              {/* Focusable so keyboard users can scroll it. */}
              {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
              <pre className="te-trace" tabIndex={0} role="region" aria-label={`Trace of ${r.id}`}>
                {d.trace}
              </pre>
            </section>
          ) : null}
        </>
      ) : (
        <Banner
          tone="stale"
          title={`Trial ${view.selectedTrial} details weren’t retained`}
          text={`This historical run only saved the verdict, tool calls, and trace for trial ${view.latestTrial} (the latest).`}
          action={(
            <Button size="sm" variant="secondary" onClick={() => { onSelectTrial(view.latestTrial); }}>
              View trial {view.latestTrial}
            </Button>
          )}
        />
      )}
    </div>
  );
}

/** Latency of each model turn as a bar with its value at the tip. */
function TurnBars({ ms }: { ms: readonly number[] }) {
  const max = Math.max(1, ...ms);
  return (
    <figure className="te-turns">
      <figcaption className="te-turns__cap">Latency per turn</figcaption>
      <ol className="te-turns__list">
        {ms.map((v, i) => (
          <li key={i}>
            <span className="te-turns__label">Turn {i + 1}</span>
            <span className="te-turns__track" aria-hidden="true">
              <span style={{ width: `${(v / max) * 100}%` }} />
            </span>
            <span className="te-turns__value num">{formatMs(v)}</span>
          </li>
        ))}
      </ol>
    </figure>
  );
}
