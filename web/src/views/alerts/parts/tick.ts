import { useNow } from '../../../design/useNow';

export const useTick = (ms = 10_000, enabled = true): number => useNow(ms, enabled);
