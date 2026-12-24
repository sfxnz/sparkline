import { useState } from 'react';
import { validCapacityValue, type CapacityTargets } from '../../../lib/prefs';
import { usePrefs } from '../../../store/prefs';

export const DEFAULT_CAPACITY_TARGETS: CapacityTargets = { firstTokenMs: 750, decodeRate: 20, failurePct: 0 };

/** Changing a target re-evaluates local results. It never alters a saved run or an existing alert. */
export function useCapacityTargets() {
  const targets = usePrefs((s) => s.capacityTargets ?? DEFAULT_CAPACITY_TARGETS);
  const set = usePrefs((s) => s.set);
  return [targets, (capacityTargets: CapacityTargets) => { set({ capacityTargets }); }] as const;
}

type Field = keyof CapacityTargets;

const TARGET_FIELDS = [
  { key: 'firstTokenMs', label: 'First token p95, max', unit: 'ms' },
  { key: 'decodeRate', label: 'Decode p10, min', unit: 'tok/s' },
  { key: 'failurePct', label: 'Failed requests, max', unit: '%' },
] as const;

function parse(key: Field, text: string): number | null {
  const decimal = text.trim().replace(',', '.');
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(decimal)) return null;
  const value = Number(decimal);
  return validCapacityValue(key, value) ? value : null;
}

/** Preview the draft immediately. Save only a completed field so typing 101% can never persist 10%. */
export function useCapacityEditor() {
  const [saved, save] = useCapacityTargets();
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>({});
  const fields = TARGET_FIELDS.map((field) => {
    const text = draft[field.key];
    return text === undefined
      ? { ...field, text: String(saved[field.key]), value: saved[field.key] }
      : { ...field, text, value: parse(field.key, text) };
  });
  const edit = (key: Field, text: string) => {
    setDraft((prev) => ({ ...prev, [key]: text }));
  };
  const discard = (key: Field) => {
    setDraft((prev) => ({ ...prev, [key]: undefined }));
  };
  const commit = (key: Field) => {
    const value = parse(key, draft[key] ?? '');
    if (value === null) return;
    if (value !== saved[key]) save({ ...saved, [key]: value });
    discard(key);
  };
  const reset = () => {
    setDraft({});
    save(DEFAULT_CAPACITY_TARGETS);
  };
  const targets = { ...saved };
  for (const { key, value } of fields) {
    if (value === null) return { targets: null, fields, edit, commit, discard, reset };
    targets[key] = value;
  }
  return { targets, fields, edit, commit, discard, reset };
}
