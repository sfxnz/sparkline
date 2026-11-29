// GPU tab arithmetic: observed peaks, means and temperature headroom (energy maths: views/shared/energy.ts).
import { tempRoom } from '../../../lib/condition';
export { mean, peak } from '../../shared/live';

export interface Headroom {
  /** Degrees below the slowdown threshold (negative when above it). */
  toSlowdown: number | null;
  toShutdown: number | null;
  level: 'ok' | 'warn' | 'crit';
  text: string;
}

/** Plain-English headroom to the GPU's own thresholds (GB10: slowdown 86 °C, shutdown 90 °C). */
export function tempHeadroom(temp: number | null, slowdown: number | null, shutdown: number | null): Headroom | null {
  const slow = tempRoom(temp, slowdown);
  const off = tempRoom(temp, shutdown);
  const toSlowdown = slow?.degrees ?? null;
  const toShutdown = off?.degrees ?? null;
  const deg = (v: number) => `${Math.abs(v)} °C`;
  const toOff = toShutdown !== null ? ` · ${deg(toShutdown)} to shutdown` : '';
  if (off?.level === 'crit') return { toSlowdown, toShutdown, level: off.level, text: `At or above shutdown (${shutdown ?? ''} °C)` };
  if (slow?.degrees === 0) return { toSlowdown, toShutdown, level: slow.level, text: `At slowdown (${slowdown ?? ''} °C)${toOff}` };
  if (slow && slow.degrees < 0) return { toSlowdown, toShutdown, level: slow.level, text: `${deg(slow.degrees)} over slowdown${toOff}` };
  if (slow) return { toSlowdown, toShutdown, level: slow.level, text: `${deg(slow.degrees)} below slowdown (${slowdown ?? ''} °C)` };
  if (off) return { toSlowdown, toShutdown, level: off.level, text: `${deg(off.degrees)} below shutdown` };
  return null;
}
