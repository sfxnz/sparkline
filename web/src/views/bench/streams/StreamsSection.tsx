// The llm-inference run's streams: while it runs, every request in flight as a live card (LivePanel, placeholders
// until the first snapshot); afterwards the concurrency sweep it measured, a timeline of every request and the last
// text of each stream. An llm-showcase run streams the same way and afterwards shows every stream's whole text instead
// (or, when the run recorded none, the last snapshot's). Runs without stream data (older runs and agents, or a run that failed before streaming) render
// nothing, and the run view's own panels explain them.
import { Check, ChevronRight, Copy } from 'lucide-react';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { paths } from '../../../app/routes';
import { Button } from '../../../design/components/Button';
import { Panel } from '../../../design/components/Panel';
import { SegmentedControl } from '../../../design/components/SegmentedControl';
import { useCopy } from '../../../design/copy';
import type { BenchRun, RunStatus } from '../../../lib/types';
import { inferenceClients, isActive, llmLevels, modelledNodes, type Modelled } from '../model';
import { Grid, LivePanel, LiveSkeleton } from './LivePanel';
import { cardState, densityFor, parseDetail, parseLive, parseShowcase, recordedLevels, slotLabel, streamNodes, textsOf, type LiveSnapshot } from './model';
import { ShowcaseOutputs } from './ShowcaseOutputs';
import { StreamCard, StreamDialog } from './StreamCard';
import { SweepPanel } from './SweepPanel';
import { TimelinePanel } from './TimelinePanel';
import './streams.css';

export function StreamsSection({ run }: { run: BenchRun }) {
  const nodes = streamNodes(run);
  const [picked, setPicked] = useState<string | null>(null);
  const node = picked !== null && nodes.includes(picked) ? picked : nodes[0];
  const state = node === undefined ? undefined : run.node_states?.[node];
  const liveRaw = state?.live;
  const detailRaw = state?.detail;
  const live = useMemo(() => parseLive(liveRaw), [liveRaw]);
  const detail = useMemo(() => parseDetail(detailRaw), [detailRaw]);
  const outputs = useMemo(() => parseShowcase(detailRaw), [detailRaw]);
  const showcase = run.bench_id === 'llm-showcase';
  const modelled = node === undefined ? null : modelledNodes({ nodes: [node], node_states: run.node_states });
  const param = (k: string) => {
    const v = run.params[k];
    return typeof v === 'number' ? v : 1;
  };
  // A showcase runs `streams` requests at once, one per stream.
  const concurrency = param(showcase ? 'streams' : 'concurrency');
  const planned = run.params.sweep === true ? llmLevels(concurrency, true) : (live?.levels ?? [concurrency]);
  const requests = showcase ? concurrency : param('requests');
  const picker =
    nodes.length > 1 && node !== undefined ? (
      <SegmentedControl label="Node" size="sm" options={nodes.map((n) => ({ value: n, label: n }))} value={node} onChange={setPicked} />
    ) : null;

  if (isActive(run.status)) {
    if (live) return <LivePanel key={node} snap={live} requests={requests} actions={picker} modelled={modelled} />;
    // Placeholders only while the payload starts up (it reports streams as soon as requests go out, at progress
    // 0.05); an agent that sends no streams at all gets nothing here, and the progress panel covers its run.
    if (run.progress > 0.05) return null;
    const endpoint = typeof run.params.base_url === 'string' && run.params.base_url ? run.params.base_url : 'the endpoint';
    return <LiveSkeleton endpoint={endpoint} levels={planned} requests={requests} title={showcase ? 'Streams' : undefined} />;
  }
  if (showcase) {
    if (outputs?.streams.length) return <ShowcaseOutputs key={node} outputs={outputs} status={run.status} actions={picker} />;
    return live?.streams.length ? <FinalOutputs key={node} snap={live} status={run.status} sweep={false} actions={picker} modelled={modelled} /> : null;
  }
  if (!live && !detail) return null;

  const levels = recordedLevels(detail, live);
  const sweep = planned.length > 1 && levels.length > 0;
  const mixedModels = inferenceClients(run).find((c) => c.node === node)?.inconsistent === true;
  const timelines = detail?.timelines ?? [];
  // Different clients can resolve a loopback address to different models. Validate only the one on screen.
  const validationHref = `${paths.benchmarks}?configure=llm-inference&from=${encodeURIComponent(run.id)}&validation=1`
    + (run.nodes.length > 1 && node !== undefined ? `&validateNode=${encodeURIComponent(node)}` : '');
  // The node picker rides on the first panel; the others follow it.
  return (
    <Fragment key={node}>
      {sweep ? (
        <SweepPanel
          validationHref={validationHref} requests={requests} levels={levels} planned={planned}
          status={run.status} mixedModels={mixedModels} actions={picker}
        />
      ) : null}
      {timelines.length ? <TimelinePanel timelines={timelines} actions={sweep ? null : picker} /> : null}
      {live?.streams.length ? <FinalOutputs snap={live} status={run.status} sweep={planned.length > 1} actions={sweep || timelines.length ? null : picker} modelled={modelled} /> : null}
    </Fragment>
  );
}

const ENDED: Partial<Record<RunStatus, string>> = { succeeded: 'finished', cancelled: 'was cancelled', failed: 'failed' };

/** The last snapshot's cards, static, behind a disclosure; streams cut off by a cancel or failure read "Stopped". */
function FinalOutputs({ snap, status, sweep, actions, modelled }: { snap: LiveSnapshot; status: RunStatus; sweep: boolean; actions: ReactNode; modelled: Modelled | null }) {
  const [shown, setShown] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const { copied, copy } = useCopy();
  const texts = useMemo(() => textsOf(snap), [snap]);
  const n = snap.streams.length;
  const density = densityFor(n, 'auto');
  const opened = open === null ? undefined : snap.streams.find((s) => s.slot === open);
  const isCopied = copied?.key === 'final' && copied.ok;
  const copyStatus = copied
    ? (copied.ok ? `Copied ${n === 1 ? 'the stream' : `${n} final outputs`}` : 'The browser blocked the clipboard')
    : '';
  const copyTextAll = useMemo(
    () =>
      snap.streams
        .map((s) => {
          const t = texts.get(s.slot);
          const think = (t?.think ?? s.think).trim();
          const answer = (t?.answer ?? s.text).trim();
          const parts = [`## Stream ${slotLabel(s.slot)}`];
          if (s.label) parts.push(`> ${s.label}`);
          if (think) parts.push('### Thinking', think);
          parts.push('### Answer', answer || '_No answer._');
          if (s.error) parts.push(`**Failed:** ${s.error}`);
          return parts.join('\n\n');
        })
        .join('\n\n'),
    [snap.streams, texts],
  );
  return (
    <Panel
      title="Final outputs"
      subtitle={`The last text of each stream when the run ${ENDED[status] ?? 'ended'}${sweep ? ` · ${n} ${n === 1 ? 'stream' : 'streams'}` : ''}`}
      actions={actions}
      className="strm-outputs"
    >
      <span className="visually-hidden" role="status">{copyStatus}</span>
      <details className="strm-outputs__details" open={shown} onToggle={(e) => { setShown(e.currentTarget.open); }}>
        <summary>
          <ChevronRight aria-hidden="true" />
          {shown ? 'Hide' : 'Show'} {n} {n === 1 ? 'stream' : 'streams'}
        </summary>
        {shown ? (
          <>
            <div className="strm-outputs__bar">
              <Button
                size="sm"
                variant="secondary"
                icon={isCopied ? <Check /> : <Copy />}
                disabled={!copyTextAll}
                onClick={() => { copy('final', copyTextAll); }}
              >
                {isCopied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <Grid density={density} count={n} label="Final outputs">
              {snap.streams.map((s) => (
                <StreamCard key={s.slot} stream={s} text={texts.get(s.slot)} state={cardState(s, false)} density={density} requests={snap.requests} showcase={snap.showcase} live={false} onOpen={setOpen} />
              ))}
            </Grid>
          </>
        ) : null}
      </details>
      {opened ? (
        <StreamDialog
          stream={opened}
          text={texts.get(opened.slot)}
          state={cardState(opened, false)}
          live={false}
          requests={snap.requests}
          showcase={snap.showcase}
          context="Final output"
          modelled={modelled}
          onClose={() => { setOpen(null); }}
        />
      ) : null}
    </Panel>
  );
}
