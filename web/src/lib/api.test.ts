import { ApiError, api, isOfflineNodeError } from './api';

describe('api client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches Idempotency-Key on mutating requests and omits it on GET', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
    );

    await api.settings();
    const getInit = fetchSpy.mock.calls[0]?.[1];
    expect(new Headers(getInit?.headers).get('Idempotency-Key')).toBeNull();

    await api.ack(42);
    const postInit = fetchSpy.mock.calls[1]?.[1];
    const postKey = new Headers(postInit?.headers).get('Idempotency-Key');
    expect(postKey).toBeTruthy();

    await api.putRules([]);
    const putInit = fetchSpy.mock.calls[2]?.[1];
    const putKey = new Headers(putInit?.headers).get('Idempotency-Key');
    expect(putKey).toBeTruthy();
    expect(putKey).not.toBe(postKey);

    await api.clearHistory('spark1');
    const delInit = fetchSpy.mock.calls[3]?.[1];
    expect(new Headers(delInit?.headers).get('Idempotency-Key')).toBeTruthy();
  });

  it('classifies 503 offline-node JSON problem responses cleanly without treating proxy 503 HTML as nodeOffline', async () => {
    const problemBody = JSON.stringify({
      problem: { message: 'Node spark3 is offline', cause: 'Connection refused', fix: 'Check agent' },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(problemBody, { status: 503, headers: { 'Content-Type': 'application/json' } }),
    );
    let err1: unknown;
    try {
      await api.history('spark3', ['gpu0.util'], 0, 10);
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(ApiError);
    expect((err1 as ApiError).kind).toBe('server');
    expect((err1 as ApiError).nodeOffline).toBe(true);
    expect(isOfflineNodeError(err1)).toBe(true);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html>Bad Gateway</html>', { status: 503, headers: { 'Content-Type': 'text/html' } }),
    );
    let err2: unknown;
    try {
      await api.settings();
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(ApiError);
    expect((err2 as ApiError).kind).toBe('unreachable');
    expect((err2 as ApiError).nodeOffline).toBe(false);
    expect(isOfflineNodeError(err2)).toBe(false);
  });
});
