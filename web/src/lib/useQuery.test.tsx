import { act, render, screen } from '@testing-library/react';
import { useConnection } from '../store/connection';
import { useQuery } from './useQuery';

function Harness({ qKey, fetcher, pollMs }: { qKey: string; fetcher: (signal: AbortSignal) => Promise<string>; pollMs?: number }) {
  const { load, reload, isLoading, isFetching } = useQuery(qKey, fetcher, { pollMs });
  return (
    <div>
      <span data-testid="state">{load.state}</span>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="fetching">{String(isFetching)}</span>
      <span data-testid="data">{'data' in load ? load.data : ''}</span>
      <button type="button" onClick={reload}>Reload</button>
    </div>
  );
}

describe('useQuery', () => {
  beforeEach(() => {
    useConnection.setState({ status: 'live', everLive: true });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads data, aborts superseded requests on key change, and ignores stale results', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: ((v: string) => void)[] = [];
    const fetcher = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          signals.push(signal);
          resolvers.push(resolve);
        }),
    );
    const { rerender, unmount } = render(<Harness qKey="a" fetcher={fetcher} />);
    expect(screen.getByTestId('state')).toHaveTextContent('loading');
    rerender(<Harness qKey="b" fetcher={fetcher} />);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => {
      resolvers[0]?.('stale-a');
      await Promise.resolve();
    });
    expect(screen.getByTestId('state')).toHaveTextContent('loading');

    await act(async () => {
      resolvers[1]?.('fresh-b');
      await Promise.resolve();
    });
    expect(screen.getByTestId('state')).toHaveTextContent('ready');
    expect(screen.getByTestId('data')).toHaveTextContent('fresh-b');

    unmount();
  });

  it('pauses polling while hidden and resumes immediately when visible again', async () => {
    vi.useFakeTimers();
    let count = 0;
    const fetcher = vi.fn(() => Promise.resolve(`v${++count}`));
    const { unmount } = render(<Harness qKey="poll" fetcher={fetcher} pollMs={5000} />);
    await act(async () => { await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(fetcher).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('gates initial mount fetch when offline or unauthorized, then fetches on recovery', async () => {
    useConnection.setState({ status: 'offline', everLive: false, retryAt: null, attempts: 0, lastError: null });
    const fetcher = vi.fn(() => Promise.resolve('recovered'));
    const { unmount } = render(<Harness qKey="gated" fetcher={fetcher} />);
    expect(fetcher).not.toHaveBeenCalled();
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(screen.getByTestId('fetching')).toHaveTextContent('false');

    useConnection.setState({ status: 'unauthorized', everLive: false, retryAt: null, attempts: 0, lastError: null });
    expect(fetcher).not.toHaveBeenCalled();

    await act(async () => {
      useConnection.setState({ status: 'live', everLive: true, retryAt: null, attempts: 0, lastError: null });
      await Promise.resolve();
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('data')).toHaveTextContent('recovered');
    unmount();
  });

  it('exposes isFetching independently from isLoading during background reloads', async () => {
    const resolvers: ((v: string) => void)[] = [];
    const fetcher = vi.fn(
      () => new Promise<string>((resolve) => { resolvers.push(resolve); }),
    );
    const { unmount } = render(<Harness qKey="bg" fetcher={fetcher} />);
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(screen.getByTestId('fetching')).toHaveTextContent('true');

    await act(async () => {
      resolvers[0]?.('v1');
      await Promise.resolve();
    });
    expect(screen.getByTestId('state')).toHaveTextContent('ready');
    expect(screen.getByTestId('loading')).toHaveTextContent('false');
    expect(screen.getByTestId('fetching')).toHaveTextContent('false');

    act(() => {
      screen.getByRole('button', { name: 'Reload' }).click();
    });
    expect(screen.getByTestId('state')).toHaveTextContent('ready');
    expect(screen.getByTestId('loading')).toHaveTextContent('false');
    expect(screen.getByTestId('fetching')).toHaveTextContent('true');

    await act(async () => {
      resolvers[1]?.('v2');
      await Promise.resolve();
    });
    expect(screen.getByTestId('data')).toHaveTextContent('v2');
    expect(screen.getByTestId('fetching')).toHaveTextContent('false');
    unmount();
  });
});
