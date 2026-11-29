// Power arithmetic for the Thermals & Power tab (energy maths is shared: views/shared/energy.ts).
import { mean, peak } from '../../shared/live';

/** Mean and peak of a power series (W). `peaks` (per-bucket maxima) are used for the peak when available. */
export function powerStats(values: ArrayLike<number | null>, peaks?: ArrayLike<number | null>): { avg: number | null; peak: number | null } {
  const avg = mean(values);
  if (avg === null) return { avg: null, peak: null };
  let best = peak(values);
  if (peaks) {
    for (let i = 0; i < values.length; i++) {
      if (values[i] == null || !Number.isFinite(values[i])) continue;
      const p = peaks[i];
      if (p != null && Number.isFinite(p) && (best === null || p > best)) best = p;
    }
  }
  return { avg, peak: best };
}
