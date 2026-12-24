import { ArrowDownRight, ArrowUpRight, Bell, Check, FilterX, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { Badge } from '../../design/components/Badge';
import { Banner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { ProblemBanner } from '../../design/components/ProblemBanner';
import { ClockTime, RelTime } from '../../design/components/RelTime';
import { SegmentedControl, type Segment } from '../../design/components/SegmentedControl';
import { Select } from '../../design/components/Select';
import { prefersReducedMotion } from '../../design/motion';
import { useNow } from '../../design/useNow';
import { formatClock, formatDuration } from '../../lib/format';
import { updateSearchParams } from '../../lib/prefs';
import type { Event } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { MAX_EVENTS, useEvents } from '../../store/events';
import { eventNodeHref } from './inferenceRules';
import { RowsSkeleton } from '../placeholders';
import {
  filterEvents,
  groupByDay,
  isFiltered,
  KIND_LABEL,
  linkRecoveries,
  NO_FILTERS,
  parseTimelineParams,
  timelineParamPatch,
  type Filters,
  type KindFilter,
  type Links,
  type SeverityFilter,
} from './model';
import { SeverityIcon, lookOf } from './SeverityBadge';
import type { LoadState } from './useEventHistory';

const PAGE = 25;

const SEVERITIES: readonly Segment<SeverityFilter>[] = [
  { value: 'all', label: 'All', ariaLabel: 'All severities' },
  { value: 'critical', label: 'Critical' },
  { value: 'warning', label: 'Warning' },
  { value: 'info', label: 'Info' },
];
const KINDS: KindFilter[] = ['all', 'alert', 'recovered', 'node', 'bench', 'system'];
const LOOK_LABEL = { critical: 'Critical', warning: 'Warning', info: 'Info', recovered: 'Recovered' } as const;

interface Props {
  load: LoadState;
  onRetry: () => void;
}

export function Timeline({ load, onRetry }: Props) {
  const events = useEvents((s) => s.events);
  const order = useCluster((s) => s.order);
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const { filters, eventId: eventParam } = useMemo(() => parseTimelineParams(search), [search]);
  const olderAlert = useEvents((s) => eventParam === null ? undefined : s.olderOpen.find((e) => e.id === eventParam));
  const [limit, setLimit] = useState(PAGE);
  const [target, setTarget] = useState<number | null>(null);
  const lastDeepLinkRef = useRef<number | null>(null);
  const deepLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const now = useNow(60_000) / 1000; // day labels ("Today") roll over at midnight

  const links = useMemo(() => linkRecoveries(events), [events]);
  const matching = useMemo(() => filterEvents(events, filters), [events, filters]);
  const loading = load.status === 'loading' && events.length === 0;
  const matchedEvent = useMemo(
    () => (eventParam !== null ? events.find((e) => e.id === eventParam) ?? null : null),
    [events, eventParam],
  );
  const matchedIdx = useMemo(
    () => (eventParam !== null ? matching.findIndex((e) => e.id === eventParam) : -1),
    [matching, eventParam],
  );
  const effectiveLimit = matchedIdx >= limit ? Math.ceil((matchedIdx + 1) / PAGE) * PAGE : limit;
  const shown = useMemo(() => matching.slice(0, effectiveLimit), [matching, effectiveLimit]);
  const groups = useMemo(() => groupByDay(shown, now), [shown, now]);
  const nodes = useMemo(() => {
    const ids = new Set(order);
    if (filters.node !== 'all') ids.add(filters.node);
    for (const e of events) if (e.node_id) ids.add(e.node_id);
    return [...ids];
  }, [order, events, filters.node]);

  // The count is announced only in response to a filter change, never as events stream in (the app already
  // announces alerts, and a count on every new event would talk over them).
  const [announced, setAnnounced] = useState('');
  const set = (patch: Partial<Filters>) => {
    const next: Filters = { ...filters, ...patch };
    const nextSearch = updateSearchParams(timelineParamPatch(next), search);
    navigate(`${pathname}${nextSearch}`, { replace: true });
    setLimit(PAGE);
    const n = filterEvents(events, next).length;
    setAnnounced(isFiltered(next) ? `${n} of ${events.length} events` : `${events.length} events`);
  };

  const clearEventParam = () => {
    const nextSearch = updateSearchParams({ event: null }, search);
    navigate(`${pathname}${nextSearch}`, { replace: true });
    lastDeepLinkRef.current = null;
    setTarget(null);
  };

  /** Bring a linked event into view: drop filters / page further if it is hidden, then scroll and focus it. */
  const jumpTo = (id: number) => {
    let idx = matching.findIndex((e) => e.id === id);
    if (idx < 0) {
      const nextSearch = updateSearchParams(timelineParamPatch(NO_FILTERS), search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
      idx = events.findIndex((e) => e.id === id);
    }
    if (idx >= effectiveLimit) setLimit(Math.ceil((idx + 1) / PAGE) * PAGE);
    setTarget(id);
  };

  // Highlight / focus from internal jumpTo(id) link clicks.
  useEffect(() => {
    if (target === null) return;
    const el = document.getElementById(`event-${target}`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    el.focus({ preventScroll: true });
    el.dataset.highlight = 'true';
    const t = setTimeout(() => {
      delete el.dataset.highlight;
      setTarget(null);
    }, 1800);
    return () => {
      clearTimeout(t);
      delete el.dataset.highlight;
    };
  }, [target, groups]);

  // Auto-scroll, focus, and highlight when ?event=<id> deep-link resolves to a visible row.
  useEffect(() => {
    if (eventParam === null) {
      lastDeepLinkRef.current = null;
      return;
    }
    if (loading || (!olderAlert && matchedIdx < 0) || lastDeepLinkRef.current === eventParam) return;
    const el = document.getElementById(olderAlert ? `open-alert-${eventParam}` : `event-${eventParam}`);
    if (!el) return;
    lastDeepLinkRef.current = eventParam;
    el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    el.focus({ preventScroll: true });
    el.dataset.highlight = 'true';
    if (deepLinkTimerRef.current !== null) clearTimeout(deepLinkTimerRef.current);
    deepLinkTimerRef.current = setTimeout(() => {
      delete el.dataset.highlight;
      deepLinkTimerRef.current = null;
    }, 1800);
  }, [eventParam, loading, matchedIdx, groups, olderAlert]);

  useEffect(() => () => {
    if (deepLinkTimerRef.current !== null) {
      clearTimeout(deepLinkTimerRef.current);
      deepLinkTimerRef.current = null;
    }
  }, []);

  const filtered = isFiltered(filters);
  const countText = loading ? '' : filtered ? `${matching.length} of ${events.length} events` : `${events.length} ${events.length === 1 ? 'event' : 'events'}`;

  let deepLinkNotice: React.ReactNode = null;
  if (!loading && eventParam !== null) {
    if (olderAlert) {
      deepLinkNotice = (
        <Banner
          tone="stale"
          title={`Alert #${eventParam} is still firing`}
          text={`This alert is older than the newest ${MAX_EVENTS} events. See Open alerts above.`}
          action={<Button size="sm" variant="ghost" onClick={clearEventParam}>Dismiss</Button>}
        />
      );
    } else if (!matchedEvent) {
      deepLinkNotice = (
        <Banner
          tone="stale"
          title={`Event #${eventParam} is not in the timeline`}
          text={`The timeline shows the newest ${MAX_EVENTS} events. The console keeps 30 days of history and retains firing alerts until they resolve.`}
          action={<Button size="sm" variant="ghost" onClick={clearEventParam}>Dismiss</Button>}
        />
      );
    } else if (matchedIdx < 0) {
      deepLinkNotice = (
        <Banner
          tone="stale"
          title={`Event #${matchedEvent.id} is hidden by active filters`}
          text={`${matchedEvent.title} does not match the current timeline filters.`}
          action={
            <div className="tl-notice__actions">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  lastDeepLinkRef.current = null;
                  const nextSearch = updateSearchParams({ ...timelineParamPatch(NO_FILTERS), event: String(matchedEvent.id) }, search);
                  navigate(`${pathname}${nextSearch}`, { replace: true });
                }}
              >
                Show event
              </Button>
              <Button size="sm" variant="ghost" onClick={clearEventParam}>Dismiss</Button>
            </div>
          }
        />
      );
    } else if (matchedEvent.kind === 'alert' && matchedEvent.resolved_ts != null) {
      deepLinkNotice = (
        <Banner
          tone="ok"
          title={`Alert #${matchedEvent.id} has resolved`}
          text={`${matchedEvent.title} cleared after ${formatDuration(matchedEvent.resolved_ts - matchedEvent.ts)} at ${formatClock(matchedEvent.resolved_ts)}.`}
          action={<Button size="sm" variant="ghost" onClick={clearEventParam}>Dismiss</Button>}
        />
      );
    }
  }

  return (
    <Panel title="Timeline" subtitle={`Up to ${MAX_EVENTS} events, newest first. Older warnings and critical alerts stay visible above while firing.`} busy={loading}>
      <div className="tl">
        <div className="tl-filters" role="group" aria-label="Filter events">
          <Select size="sm" aria-label="Node" value={filters.node} onChange={(e) => { set({ node: e.target.value }); }}>
            <option value="all">All nodes</option>
            {nodes.map((n) => <option key={n} value={n}>{n}</option>)}
          </Select>
          <SegmentedControl size="sm" label="Severity" options={SEVERITIES} value={filters.severity} onChange={(v) => { set({ severity: v }); }} />
          <Select size="sm" aria-label="Kind" value={filters.kind} onChange={(e) => { set({ kind: e.target.value as KindFilter }); }}>
            {KINDS.map((k) => <option key={k} value={k}>{k === 'all' ? 'All kinds' : KIND_LABEL[k]}</option>)}
          </Select>
          <div className="tl-search">
            <Search className="tl-search__icon" aria-hidden="true" />
            <input
              type="search"
              className="input tl-search__input"
              aria-label="Search events"
              placeholder="Search events…"
              value={filters.q ?? ''}
              onChange={(e) => { set({ q: e.target.value }); }}
            />
          </div>
          <span className="tl-filters__count t-footnote t-secondary">{countText}</span>
          <span className="visually-hidden" role="status">{announced}</span>
          {filtered ? (
            <Button size="sm" variant="ghost" icon={<FilterX />} onClick={() => { set(NO_FILTERS); }}>
              Clear filters
            </Button>
          ) : null}
        </div>

        {deepLinkNotice}
        {load.status === 'error' ? <ProblemBanner problem={load.problem} action={<Button size="sm" onClick={onRetry}>Retry</Button>} /> : null}

        {loading ? (
          <RowsSkeleton rows={8} />
        ) : events.length === 0 ? (
          <EmptyState icon={Bell} title="No events yet" compact action={<Button size="sm" onClick={showRules}>Review alert rules</Button>}>
            Alerts, recoveries and node status changes appear here as they happen. The console keeps 30 days of history and retains firing alerts until they resolve.
          </EmptyState>
        ) : matching.length === 0 ? (
          <EmptyState icon={FilterX} title="No events match these filters" compact action={<Button size="sm" onClick={() => { set(NO_FILTERS); }}>Clear filters</Button>}>
            Try another node, severity, kind or search term.
          </EmptyState>
        ) : (
          <>
            {groups.map((g) => (
              <section key={g.key} className="tl-day" aria-labelledby={`day-${g.key}`}>
                <h3 id={`day-${g.key}`} className="tl-day__label t-eyebrow">{g.label}</h3>
                <ol className="tl-list">
                  {g.events.map((e) => <TimelineRow key={e.id} e={e} links={links} onJump={jumpTo} />)}
                </ol>
              </section>
            ))}
            {matching.length > effectiveLimit ? (
              <div className="tl-more">
                <Button size="sm" variant="secondary" onClick={() => { setLimit((l) => Math.max(l, effectiveLimit) + PAGE); }}>
                  Show {Math.min(PAGE, matching.length - effectiveLimit)} older
                </Button>
                <span className="t-footnote t-tertiary">{matching.length - effectiveLimit} more</span>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Panel>
  );
}

/** Bring the rules editor (further down this page) into view and move focus to its first control. */
function showRules() {
  const rules = document.querySelector<HTMLElement>('.alerts-rules');
  if (!rules) return;
  rules.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  rules.querySelector<HTMLElement>('input, select, button')?.focus({ preventScroll: true });
}

function TimelineRow({ e, links, onJump }: { e: Event; links: Links; onJump: (id: number) => void }) {
  const look = lookOf(e);
  const recovery = links.recoveryOf.get(e.id);
  const alert = links.alertOf.get(e.id);
  const open = e.kind === 'alert' && e.resolved_ts == null;
  const tone = look === 'critical' ? 'crit' : look === 'warning' ? 'warn' : look === 'recovered' ? 'ok' : 'stale';
  return (
    <li id={`event-${e.id}`} className={`tl-row tl-row--${look}`} tabIndex={-1}>
      <div className="tl-row__time">
        <ClockTime ts={e.ts} className="tl-row__clock" />
        <RelTime ts={e.ts} className="tl-row__ago" />
      </div>
      <div className="tl-row__rail" aria-hidden="true">
        <SeverityIcon severity={e.severity} kind={e.kind} />
      </div>
      <div className="tl-row__main">
        <p className="tl-row__title">
          <span className="visually-hidden">{LOOK_LABEL[look]}: </span>
          {e.title}
        </p>
        <p className="tl-row__detail">{e.detail}</p>
        <div className="tl-row__meta">
          <Badge size="sm" tone={tone} aria-hidden="true">
            {LOOK_LABEL[look]}
          </Badge>
          {open ? <Badge size="sm" tone="neutral" className="tl-tag--open">{e.acked ? 'Open · acknowledged' : 'Open'}</Badge> : null}
          {e.kind === 'alert' && e.acked && !open ? (
            <span className="tl-meta-text">
              <Check aria-hidden="true" /> Acknowledged
            </span>
          ) : null}
          {recovery ? (
            <button type="button" className="tl-link" onClick={() => { onJump(recovery.id); }}>
              Cleared after {formatDuration(recovery.ts - e.ts)} at {formatClock(recovery.ts)}
              <ArrowUpRight aria-hidden="true" />
            </button>
          ) : e.kind === 'alert' && e.resolved_ts != null ? (
            <span className="tl-meta-text">Cleared after {formatDuration(e.resolved_ts - e.ts)}</span>
          ) : null}
          {alert ? (
            <button type="button" className="tl-link" onClick={() => { onJump(alert.id); }}>
              Alert raised at {formatClock(alert.ts)}
              <ArrowDownRight aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="tl-row__node">
        {e.node_id ? <Link href={eventNodeHref(e.node_id, e.metric)} className="node-chip">{e.node_id}</Link> : <span className="t-footnote t-tertiary">Cluster</span>}
      </div>
    </li>
  );
}
