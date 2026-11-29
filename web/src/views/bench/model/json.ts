// Shared defensive JSON / primitive guards and safe timestamp helpers for benchmark models.

export type JsonObj = Record<string, unknown>;

export const isObj = (v: unknown): v is JsonObj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const obj = (v: unknown): JsonObj | null => (isObj(v) ? v : null);
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const count = (v: unknown): number => Math.max(0, Math.round(num(v) ?? 0));
export const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

export const strs = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : [];

export const nums = (v: unknown, max: number): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).slice(0, max) : [];

/** ISO timestamp string for an epoch-seconds value, or undefined when non-finite (avoids RangeError). */
export function safeIsoTime(ts: number | null | undefined): string | undefined {
  if (ts == null || !Number.isFinite(ts)) return undefined;
  const d = new Date(ts * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}
