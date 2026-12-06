// One recommended setting: what it is, what each node says about it (with Apply and Undo where a click can do it),
// what owners claim for it, whether Sparkline measured it, what could go wrong, the commands by hand and the sources.
import { ArrowRight, Check, CircleCheck, CircleHelp, CircleSlash, Copy, Lightbulb, MessagesSquare, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'wouter';
import { Badge, type BadgeTone } from '../../design/components/Badge';
import { Banner, ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { Panel } from '../../design/components/Panel';
import { Table, type Column } from '../../design/components/Table';
import { useCopy } from '../../design/copy';
import { sentence } from '../../lib/format';
import type { Problem, RecGoal, RecMeasurement, RecMetric, RecState, Recommendation } from '../../lib/types';
import { actionFor, byHandNote, survivesReboot, takesEffect, type NodeRow, type Standing, type Verb } from './model';
import { rowKey, type RowStatus } from './useRecommendations';

const BY_HAND = 'Apply or undo by hand';

const GOAL: Record<RecGoal, string> = {
  cooler: 'Makes the machine cooler',
  quieter: 'Makes the machine quieter',
  roomier: 'Frees memory',
  faster: 'Makes the machine faster',
};

interface Look {
  label: string;
  icon: LucideIcon;
  tone: BadgeTone;
  textTone?: string;
}
const STATE: Record<RecState, Look> = {
  'not-applied': { label: 'Recommended', icon: Lightbulb, tone: 'accent' },
  applied: { label: 'Applied', icon: CircleCheck, tone: 'ok' },
  'not-applicable': { label: 'Not applicable', icon: CircleSlash, tone: 'stale' },
  unknown: { label: 'Unknown', icon: CircleHelp, tone: 'stale' },
};
const NO_ANSWER: Look = { label: 'No answer', icon: TriangleAlert, tone: 'warn' };
const FAILED: Record<string, string> = { apply: 'Apply failed', undo: 'Undo failed', reapply: 'Applying it again at boot failed' };
const BUTTON: Record<Verb, { idle: string; pending: string }> = {
  apply: { idle: 'Apply', pending: 'Applying…' },
  undo: { idle: 'Undo', pending: 'Undoing…' },
};

/** State as icon + words in its tone inside design-system Badge, never colour alone. */
function Pill({ label, icon: Icon, tone }: Look) {
  return (
    <Badge tone={tone} size="sm" className="rec-pill">
      <Icon className="rec-pill__icon" aria-hidden="true" strokeWidth={2.25} />
      <span>{label}</span>
    </Badge>
  );
}

function standingLook(standing: Standing, rows: readonly NodeRow[]): Look {
  if (standing === 'recommended') {
    const n = rows.filter((r) => r.item?.state === 'not-applied').length;
    return { ...STATE['not-applied'], label: `Recommended on ${n} of ${rows.length} ${rows.length === 1 ? 'node' : 'nodes'}` };
  }
  if (standing === 'done') return { ...STATE.applied, label: 'Applied on every node' };
  const unknown = rows.some((r) => !r.item || r.item.state === 'unknown');
  return unknown ? { ...STATE.unknown, label: 'Not known on every node' } : { ...STATE['not-applicable'], label: 'Nothing to apply' };
}

function PassiveProblem({ problem }: { problem: Problem }) {
  const text = [problem.cause, problem.fix].filter(Boolean).map(sentence).join(' ');
  return <Banner tone="warn" title={problem.message} text={text} />;
}

export type AskHandler = (recId: string, node: string, verb: Verb) => void;
export type AskBatchHandler = (recId: string, nodes: string[]) => void;

function NodeItem({
  rec,
  row,
  status,
  onAsk,
  onDismissError,
}: {
  rec: Recommendation;
  row: NodeRow;
  status: RowStatus | null;
  onAsk: AskHandler;
  onDismissError: (node: string, recId: string) => void;
}) {
  const item = row.item;
  const pending = status && 'pending' in status ? status.pending : null;
  const verb = pending ?? actionFor(rec, row);
  const text = verb ? BUTTON[verb][pending ? 'pending' : 'idle'] : '';
  // Sparkline would make this change, and this node's helper is missing.
  const noHelper = item && rec.one_click && (item.state === 'not-applied' || (item.state === 'applied' && item.managed)) ? row.helper : null;
  return (
    <li className="rec-node">
      <div className="rec-node__head">
        <span className="rec-node__name">{row.node}</span>
        <Pill {...(item ? STATE[item.state] : NO_ANSWER)} />
      </div>
      <div className="rec-node__body">
        {item ? (
          <>
            <p>{item.detail}</p>
            {item.state === 'applied' && !item.managed ? <p className="rec-node__note">Applied outside Sparkline, so Sparkline does not offer to undo it.</p> : null}
            {item.last && !item.last.ok ? (
              <p className="rec-node__failed tone-crit">
                <TriangleAlert aria-hidden="true" />
                <span>{FAILED[item.last.action] ?? 'The last change failed'}: {item.last.message}</span>
              </p>
            ) : null}
            {noHelper ? (
              <>
                <PassiveProblem problem={noHelper} />
                <p className="rec-node__note">The commands are under “{BY_HAND}” below.</p>
              </>
            ) : null}
            {!rec.one_click && item.state === 'not-applied' ? <p className="rec-node__note">Not a one-click setting: follow the steps under “{BY_HAND}” below.</p> : null}
          </>
        ) : (
          <PassiveProblem problem={row.problem} />
        )}
        {status && 'problem' in status ? (
          <ProblemBanner
            problem={status.problem}
            action={<Button size="sm" variant="ghost" onClick={() => { onDismissError(row.node, rec.id); }}>Dismiss</Button>}
          />
        ) : null}
      </div>
      {item && verb ? (
        // aria-disabled, not disabled: the button keeps the focus that the closing dialog hands back to it.
        <Button
          className="rec-node__action"
          size="sm"
          variant={verb === 'apply' ? 'primary' : 'secondary'}
          aria-disabled={pending ? true : undefined}
          aria-label={`${text} ${rec.title} on ${row.node}`}
          onClick={() => { if (!pending) onAsk(rec.id, row.node, verb); }}
        >
          {text}
        </Button>
      ) : null}
    </li>
  );
}

const METRIC_COLUMNS: Column<RecMetric>[] = [
  { id: 'metric', header: 'Metric', render: (r) => r.label },
  { id: 'before', header: 'Before', align: 'end', render: (r) => `${r.before} ${r.unit}` },
  { id: 'after', header: 'After', align: 'end', render: (r) => `${r.after} ${r.unit}` },
];

function NewTab() {
  return <span className="visually-hidden"> (opens in a new tab)</span>;
}

function Evidence({ title, measurement: m }: { title: string; measurement: RecMeasurement | null }) {
  if (!m) {
    return (
      <p className="rec-evidence__state">
        <MessagesSquare aria-hidden="true" />
        <span>Not measured by Sparkline yet: community claim</span>
      </p>
    );
  }
  const summaryDeltas = m.results.map((r) => `${r.label}: ${r.before} → ${r.after} ${r.unit}`).join('; ');
  return (
    <div className="rec-evidence">
      <p className="rec-evidence__state tone-ok">
        <CircleCheck aria-hidden="true" />
        <span>Measured on a DGX Spark</span>
      </p>
      <p className="rec-evidence__meta">{m.date} · {m.machine}</p>
      <Table caption={`Measured before and after: ${title}`} columns={METRIC_COLUMNS} rows={m.results} rowKey={(r) => r.label} />
      <p className="rec-evidence__meta">{m.method}</p>
      {summaryDeltas ? <p className="rec-evidence__summary">Measured summary: {summaryDeltas}.</p> : null}
      {m.doc ? <p className="rec-evidence__meta">Local evidence reference: <code>{m.doc}</code></p> : null}
    </div>
  );
}

function Commands({ label, name, commands }: { label: string; name: string; commands: readonly string[] }) {
  const text = commands.join('\n');
  const { copied, copy } = useCopy();
  return (
    <div className="rec-cmd">
      <div className="rec-cmd__head">
        <p className="rec-h">{label}</p>
        <Button size="sm" variant="ghost" icon={copied?.ok ? <Check /> : <Copy />} aria-label={`Copy ${name}`} onClick={() => { copy('cmd', text); }}>
          {copied === null ? 'Copy' : copied.ok ? 'Copied' : 'Not copied'}
        </Button>
        <span className="visually-hidden" role="status">{copied === null ? '' : copied.ok ? 'Copied' : 'The browser blocked the clipboard'}</span>
      </div>
      <pre className="rec-cmd__pre"><code>{text}</code></pre>
    </div>
  );
}

interface Props {
  rec: Recommendation;
  rows: readonly NodeRow[];
  standing: Standing;
  /** Row status map keyed by `rowKey(node, rec.id)`. */
  statuses: Readonly<Record<string, RowStatus | null>>;
  focusNode?: string | null;
  onAsk: AskHandler;
  onAskAll: AskBatchHandler;
  onDismissError: (node: string, recId: string) => void;
}

export function RecCard({ rec, rows, standing, statuses, focusNode, onAsk, onAskAll, onDismissError }: Props) {
  // Open from the start where typing the commands is the only way: not one-click, or a node without the helper.
  const byHandFirst = !rec.one_click || rows.some((r) => r.item && r.item.state === 'not-applied' && r.helper);
  // Once the user explicitly toggles <details>, respect their choice across 15s polls.
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const detailsOpen = manualOpen ?? byHandFirst;
  const [secondaryManualOpen, setSecondaryManualOpen] = useState<boolean | null>(null);
  const secondaryDefault = standing !== 'done';
  const secondaryOpen = secondaryManualOpen ?? secondaryDefault;

  const note = byHandNote(rec);
  const eligibleApplyNodes = rows
    .filter((r) => {
      if (actionFor(rec, r) !== 'apply') return false;
      const st = statuses[rowKey(r.node, rec.id)];
      return !(st && 'pending' in st);
    })
    .map((r) => r.node);

  const nodeQuery = focusNode ? `node=${encodeURIComponent(focusNode)}` : '';
  const fitHref = nodeQuery ? `/fit?${nodeQuery}` : '/fit';
  const benchHref = nodeQuery ? `/benchmarks?configure=1&${nodeQuery}` : '/benchmarks?configure=1';

  const secondaryContent = (
    <div className="rec-secondary__body">
      <dl className="rec-facts">
        <div>
          <dt className="rec-h">Claimed benefit</dt>
          <dd>{rec.benefit}</dd>
        </div>
        <div>
          <dt className="rec-h">Claimed cost</dt>
          <dd>{rec.cost}</dd>
        </div>
        <div>
          <dt className="rec-h">Takes effect</dt>
          <dd>{takesEffect(rec)}</dd>
        </div>
        <div>
          <dt className="rec-h">Survives a reboot</dt>
          <dd>{survivesReboot(rec)}</dd>
        </div>
      </dl>

      <div>
        <h3 className="rec-h">Evidence</h3>
        <Evidence title={rec.title} measurement={rec.measurement} />
      </div>

      <div>
        <h3 className="rec-h">What could go wrong</h3>
        <ul className="rec-list">
          {rec.risks.map((r) => <li key={r}>{r}</li>)}
        </ul>
      </div>

      <details
        className="rec-manual"
        open={detailsOpen}
        onToggle={(e) => {
          const next = e.currentTarget.open;
          if (next !== detailsOpen) setManualOpen(next);
        }}
      >
        <summary>{BY_HAND}</summary>
        {note ? <p className="rec-manual__note">{note}</p> : null}
        <Commands label="To apply" name={`the commands to apply ${rec.title}`} commands={rec.apply} />
        <Commands label="To undo" name={`the commands to undo ${rec.title}`} commands={rec.undo} />
      </details>

      <div>
        <h3 className="rec-h">Sources</h3>
        <ul className="rec-list">
          {rec.sources.map((s) => (
            <li key={`${s.url} ${s.title}`}>
              <a href={s.url} target="_blank" rel="noreferrer">{s.title}<NewTab /></a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );

  return (
    <Panel className="rec-card" title={rec.title} subtitle={GOAL[rec.goal]} actions={<Pill {...standingLook(standing, rows)} />}>
      <div className="rec-body">
        <p className="rec-summary">{rec.summary}</p>

        {rows.length ? (
          <div className="rec-nodes-wrap">
            {eligibleApplyNodes.length >= 2 ? (
              <div className="rec-nodes-bar">
                <span className="rec-nodes-bar__label">{eligibleApplyNodes.length} nodes ready</span>
                <Button size="sm" variant="primary" onClick={() => { onAskAll(rec.id, eligibleApplyNodes); }}>
                  Apply on all nodes
                </Button>
              </div>
            ) : null}
            <ul className="rec-nodes" aria-label={`${rec.title}: your nodes`}>
              {rows.map((row) => (
                <NodeItem
                  key={row.node}
                  rec={rec}
                  row={row}
                  status={statuses[rowKey(row.node, rec.id)] ?? null}
                  onAsk={onAsk}
                  onDismissError={onDismissError}
                />
              ))}
            </ul>
          </div>
        ) : (
          <p className="rec-node__note">No nodes are configured yet.</p>
        )}

        {standing === 'done' ? (
          <details
            className="rec-secondary"
            open={secondaryOpen}
            onToggle={(e) => {
              const next = e.currentTarget.open;
              if (next !== secondaryOpen) setSecondaryManualOpen(next);
            }}
          >
            <summary>Details, evidence &amp; sources</summary>
            {secondaryContent}
          </details>
        ) : (
          secondaryContent
        )}

        <div className="rec-links">
          {rec.goal === 'roomier' ? (
            <Link href={fitHref} className="btn btn--secondary btn--sm">
              <span>Check fit</span>
              <ArrowRight className="rec-links__icon" aria-hidden="true" />
            </Link>
          ) : null}
          <Link href={benchHref} className="btn btn--secondary btn--sm">
            <span>Run benchmark</span>
            <ArrowRight className="rec-links__icon" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </Panel>
  );
}
