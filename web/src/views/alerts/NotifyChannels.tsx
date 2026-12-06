import { BellOff, Send } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '../../design/components/Badge';
import { Banner, ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { CommandLine } from '../../design/components/CommandLine';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { RelTime } from '../../design/components/RelTime';
import { StatusPill } from '../../design/components/StatusPill';
import { Table, type Column } from '../../design/components/Table';
import { useHashTarget } from '../../design/useHashTarget';
import { api, problemOf } from '../../lib/api';
import { formatClock } from '../../lib/format';
import { useLoadable } from '../../lib/loadable';
import type { ChannelKind, NotifyChannelStatus, Problem, Severity } from '../../lib/types';
import { useConnection } from '../../store/connection';
import { RowsSkeleton } from '../placeholders';

const POLL_MS = 15_000;
const KIND_LABEL: Record<ChannelKind, string> = { ntfy: 'ntfy', discord: 'Discord', slack: 'Slack', webhook: 'Webhook' };
const SENDS: Record<Severity, string> = { info: 'Every alert', warning: 'Warning and above', critical: 'Critical only' };
const SNIPPET = `[[notify]]
name = "phone"
kind = "ntfy"  # or "discord", "slack", "webhook"
url = "https://ntfy.sh/<your-topic>"`;

type Tested = { name: string; ok: true } | { name: string; ok: false; problem: Problem };

function LastDelivery({ row }: { row: NotifyChannelStatus }) {
  const { last, pending, retry_at } = row;
  return (
    <div className="notify-last">
      {last ? (
        <span className="notify-last__result">
          <StatusPill size="sm" status={last.ok ? 'healthy' : 'error'} label={last.ok ? 'Delivered' : 'Failed'} />
          <span className="t-footnote">
            {last.test ? 'Test, ' : ''}
            <RelTime ts={last.ts} />
          </span>
        </span>
      ) : (
        <span className="t-footnote">Nothing sent since the console started</span>
      )}
      {last?.problem ? <span className="t-footnote">{last.problem.cause}</span> : null}
      {pending > 0 ? (
        <span className="t-footnote">
          {pending} waiting{retry_at ? `, next try at ${formatClock(retry_at)}` : ''}
        </span>
      ) : null}
    </div>
  );
}

export function NotifyChannels() {
  useHashTarget('notifications');
  const [load, update] = useLoadable<NotifyChannelStatus[]>('notify-channels');
  const [attempt, setAttempt] = useState(0);
  const [testing, setTesting] = useState<string | null>(null);
  const [tested, setTested] = useState<Tested | null>(null);
  const [refreshErrorDismissed, setRefreshErrorDismissed] = useState(false);

  const reqIdRef = useRef(0);
  const rowsRef = useRef<NotifyChannelStatus[] | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const hasData = load.state === 'ready' || load.state === 'refresh-failed';
  useEffect(() => {
    rowsRef.current = hasData ? load.data : null;
  }, [hasData, load]);

  const fetchChannels = useCallback(() => {
    const id = ++reqIdRef.current;
    api.notifyChannels().then(
      (rows) => {
        if (!mountedRef.current || id !== reqIdRef.current) return;
        rowsRef.current = rows;
        setRefreshErrorDismissed(false);
        update({ data: rows });
      },
      (e: unknown) => {
        if (!mountedRef.current || id !== reqIdRef.current) return;
        setRefreshErrorDismissed(false);
        update({ error: e });
      },
    );
  }, [update]);

  // Initial fetch (and explicit Retry).
  useEffect(() => {
    fetchChannels();
  }, [attempt, fetchChannels]);

  // Visibility- and connection-aware 15s polling, active ONLY after initial load succeeded (never in initial error).
  useEffect(() => {
    if (!hasData) return;

    const canPoll = () => {
      if (typeof document !== 'undefined' && document.hidden) return false;
      const st = useConnection.getState().status;
      return st !== 'offline' && st !== 'unauthorized' && st !== 'reconnecting';
    };

    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const syncTimer = () => {
      stopTimer();
      if (canPoll()) {
        timer = setInterval(() => {
          if (canPoll()) fetchChannels();
        }, POLL_MS);
      }
    };

    syncTimer();

    const onVis = () => {
      if (canPoll()) {
        fetchChannels();
        syncTimer();
      } else {
        stopTimer();
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);

    let wasPaused = !canPoll();
    const unsubConn = useConnection.subscribe(() => {
      const paused = !canPoll();
      if (paused === wasPaused) return;
      wasPaused = paused;
      if (!paused) {
        fetchChannels();
        syncTimer();
      } else {
        stopTimer();
      }
    });

    return () => {
      stopTimer();
      unsubConn();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [hasData, fetchChannels]);

  const sendTest = useCallback(async (name: string) => {
    // Supersede any in-flight poll so it cannot overwrite this test's result.
    const testId = ++reqIdRef.current;
    setTesting(name);
    setTested(null);
    try {
      const row = await api.testNotify(name);
      if (!mountedRef.current) return;
      // Bump reqId again so any poll started before this resolved is discarded.
      if (testId === reqIdRef.current) {
        reqIdRef.current++;
      }
      const prev = rowsRef.current;
      if (prev) {
        const next = prev.map((r) => (r.name === row.name ? row : r));
        rowsRef.current = next;
        update({ data: next });
      }
      if (row.last?.ok) {
        setTested({ name, ok: true });
      } else {
        setTested({
          name,
          ok: false,
          problem: row.last?.problem ?? {
            message: `Could not send to '${name}'`,
            cause: row.last ? 'The channel rejected the test without details.' : 'The console did not record a delivery result.',
            fix: 'Check the channel configuration in console.toml and try again.',
          },
        });
      }
    } catch (e) {
      if (!mountedRef.current) return;
      setTested({ name, ok: false, problem: problemOf(e, 'send the test') });
    } finally {
      if (mountedRef.current) setTesting(null);
    }
  }, [update]);

  const columns = useMemo<Column<NotifyChannelStatus>[]>(() => [
    {
      id: 'channel',
      header: 'Channel',
      render: (r) => (
        <div className="notify-channel">
          <span className="notify-channel__name">{r.name}</span>
          <Badge tone="neutral" size="sm" className="notify-channel__kind">{KIND_LABEL[r.kind]}</Badge>
        </div>
      ),
    },
    { id: 'host', header: 'Host', render: (r) => <span className="notify-host">{r.host}</span> },
    { id: 'sends', header: 'Sends', render: (r) => `${SENDS[r.min_severity]}${r.send_resolved ? ', and recoveries' : ''}` },
    { id: 'last', header: 'Last delivery', render: (r) => <LastDelivery row={r} /> },
    {
      id: 'test',
      header: 'Test',
      align: 'end',
      render: (r) => (
        <Button size="sm" icon={<Send />} disabled={testing !== null} aria-label={`Send test to ${r.name}`} onClick={() => { void sendTest(r.name); }}>
          {testing === r.name ? 'Sending…' : 'Send test'}
        </Button>
      ),
    },
  ], [testing, sendTest]);

  const retry = () => {
    update('loading');
    setAttempt((n) => n + 1);
  };

  const rows = hasData ? load.data : null;
  const loadProblem = load.state === 'error' ? problemOf(load.error, 'load the notification channels') : null;
  const refreshProblem = load.state === 'refresh-failed' && !refreshErrorDismissed
    ? problemOf(load.error, 'refresh the notification channels')
    : null;

  return (
    <Panel
      id="notifications"
      className="alerts-notify"
      title="Notifications"
      subtitle="Where alerts and recoveries are sent when no browser is open. Channels are set in console.toml."
      flush={rows !== null && rows.length > 0}
      busy={load.state === 'loading'}
    >
      {load.state === 'loading' ? (
        <RowsSkeleton rows={2} />
      ) : loadProblem ? (
        <ProblemState compact message={loadProblem.message} cause={loadProblem.cause} fix={loadProblem.fix} onRetry={retry} />
      ) : rows && rows.length === 0 ? (
        <EmptyState compact icon={BellOff} title="No notification channels">
          <p>
            Add a <code>[[notify]]</code> table to <code>/etc/sparkline/console.toml</code> and restart the console.
          </p>
          <div className="notify-snippet"><CommandLine text={SNIPPET} what="notify table" /></div>
          <ChannelDocs />
        </EmptyState>
      ) : rows ? (
        <>
          {refreshProblem ? (
            <div className="notify-tested">
              <ProblemBanner
                problem={refreshProblem}
                action={<Button size="sm" variant="ghost" onClick={() => { setRefreshErrorDismissed(true); }}>Dismiss</Button>}
              />
            </div>
          ) : null}
          <Table caption="Notification channels" columns={columns} rows={rows} rowKey={(r) => r.name} />
          {tested ? (
            <div className="notify-tested">
              {tested.ok ? (
                <Banner
                  tone="ok"
                  title={`Test sent to ${tested.name}`}
                  text="The channel accepted it."
                  action={<Button size="sm" variant="ghost" onClick={() => { setTested(null); }}>Dismiss</Button>}
                />
              ) : (
                <ProblemBanner
                  problem={tested.problem}
                  action={<Button size="sm" variant="ghost" onClick={() => { setTested(null); }}>Dismiss</Button>}
                />
              )}
            </div>
          ) : null}
          <details className="notify-guide">
            <summary className="t-footnote">Supported channel types &amp; config options</summary>
            <ChannelDocs />
          </details>
        </>
      ) : null}
    </Panel>
  );
}

function ChannelDocs() {
  return (
    <dl className="notify-docs">
      <div>
        <dt><code>ntfy</code></dt>
        <dd><code>url</code> must include the topic path (e.g. <code>https://ntfy.sh/&lt;topic&gt;</code>); optional <code>token</code> for Bearer auth.</dd>
      </div>
      <div>
        <dt><code>discord</code></dt>
        <dd>Discord webhook <code>url</code> (<code>https://discord.com/api/webhooks/...</code>).</dd>
      </div>
      <div>
        <dt><code>slack</code></dt>
        <dd>Slack incoming webhook <code>url</code> (<code>https://hooks.slack.com/services/...</code>).</dd>
      </div>
      <div>
        <dt><code>webhook</code></dt>
        <dd>Generic HTTP/HTTPS JSON <code>POST</code> endpoint <code>url</code>; optional <code>token</code> for Bearer auth.</dd>
      </div>
      <div>
        <dt>Options</dt>
        <dd><code>name</code> (unique), <code>min_severity</code> (<code>&quot;info&quot;</code>, <code>&quot;warning&quot;</code>, <code>&quot;critical&quot;</code>; default <code>&quot;warning&quot;</code>), <code>send_resolved</code> (default <code>true</code>).</dd>
      </div>
    </dl>
  );
}
