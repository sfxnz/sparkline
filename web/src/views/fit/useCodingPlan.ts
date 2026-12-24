import { api } from '../../lib/api';
import type { CapacityRequest } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';

/** No Hugging Face or engine requests. Re-evaluate numbers or a known preset against the console's samples. */
export function useCodingPlan(request: CapacityRequest | null) {
  const live = useConnection((s) => s.status === 'live');
  const membership = useCluster((s) => JSON.stringify(s.order.map((id) => [id, s.nodes[id]?.status])));
  const key = JSON.stringify([live, membership, request]);
  const result = useQuery(key, async (signal) => {
    // Avoid a new reservation calculation for every keystroke. Superseded results never remain visible.
    await new Promise((resolve) => setTimeout(resolve, 200));
    signal.throwIfAborted();
    if (!request) throw new Error('Missing model details');
    return api.fitPlan(request, signal);
  }, { enabled: live && !!request, pollMs: 10_000 });
  return { ...result, live };
}
