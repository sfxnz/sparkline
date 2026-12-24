import { api } from '../../../lib/api';
import type { CacheMode, LaunchEstimate } from '../../../lib/types';
import { useQuery } from '../../../lib/useQuery';
import { EXL3, NATIVE } from '../../fit/deepseekSource';
import type { EngineReport } from '../../fit/engineReport';
import { AGENT_DEFAULTS } from '../../fit/goals';
import type { LiveTarget } from './endpoints';
import type { Endpoint } from './workload';

export const is1214 = (id?: string) => id === NATIVE;

export function confirmedLayout(
  server: Endpoint, report: EngineReport, profiles: LaunchEstimate[], requested: string | null,
) {
  const boot = report.packed1214;
  if (!boot || server.model !== NATIVE || report.engine !== 'vLLM' || !report.wholeWindows ||
      report.ranks !== 2 || report.context !== 500000 || (report.sequences !== 16 && report.sequences !== 4) ||
      (server.limit != null && server.limit !== report.context) ||
      (server.cacheAtLimit != null && server.cacheAtLimit !== report.pool)) return;
  const matches = profiles.filter((p) => p.scheduler_slots === report.sequences && p.prefill_tokens === boot.prefill && p.cache_bytes === boot.cacheBytes &&
    p.equivalent_at_limit === report.pool);
  const p = matches[0];
  if (!p || matches.length !== 1 || (requested !== null && p.configuration !== requested)) return;
  if (p.windows.length !== 8 || p.windows.some((w, i) =>
    i >= p.scheduler_slots ? w !== 0 : !Number.isSafeInteger(w) || w <= 0 || w > (p.windows[i - 1] ?? 500000))) return;
  // A provisioned engine has already reserved memory on both ranks. Never apply the fresh-load
  // verdict here and never add free memory to this pool.
  return { configuration: p.configuration, slots: p.scheduler_slots, equivalent: p.equivalent_at_limit, windows: p.windows };
}

export interface PackedCache {
  configuration: CacheMode;
  slots: 4 | 16;
  equivalent: number;
  windows: number[];
}

/** Reuse the console's page model. A URL, served name, or cache counter alone cannot establish it. */
export function usePackedCache(server: Endpoint | undefined, detected: LiveTarget | undefined,
  report: EngineReport | undefined, requested: string | null, expectedSlots: string | null) {
  const slots = report?.sequences;
  const eligible = server?.model === NATIVE && !!report?.packed1214 && !server.profile &&
    (slots === 4 || slots === 16) && (!detected || detected.engine.toLowerCase() === 'vllm');
  const { load } = useQuery('packed-1214-' + String(eligible && slots), async (signal) => {
    const plan = await api.fitPlan({
      ...AGENT_DEFAULTS, placement: 'tp2',
      launch: {
        model: EXL3, engine: 'vllm-e23-1214', configuration: 'auto',
        ...(slots === 4 ? { scheduler_slots: slots } : {}),
      },
    }, signal);
    return plan.launch_options ?? [];
  }, { enabled: eligible });
  if (!eligible) return {};
  if (load.state === 'loading') return { message: 'Checking the 1214 cache layout…' };
  if (load.state !== 'ready') return { message: 'The console could not check the packed cache. Full-window accounting still applies.' };
  const cache = expectedSlots === null || expectedSlots === String(slots)
    ? confirmedLayout(server, report, load.data, requested) : undefined;
  return cache ? { cache } : { message: 'Startup settings differ from the selected plan or live server. Full-window accounting still applies.' };
}
