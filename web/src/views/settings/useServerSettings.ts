import { useCallback, useEffect, useRef, useState } from 'react';
import { api, problemOf } from '../../lib/api';
import { dataOf } from '../../lib/loadable';
import type { ConsoleSettings, Problem } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useCluster } from '../../store/cluster';
import { apply, changed, toDraft, validate, type Draft, type SettingsKey } from './model';

export type ServerSettingsLoad =
  | { status: 'loading' }
  | { status: 'error'; problem: Problem }
  | { status: 'ready'; settings: ConsoleSettings };

export type SaveSection = (draft: Draft, fields: readonly SettingsKey[]) => Promise<ConsoleSettings>;

/** Console settings: fetched fresh via useQuery, synced with WS updates, and saves serialized on latest state. */
export function useServerSettings() {
  const { load: query, reload } = useQuery('console-settings', (signal) => api.settings(signal));
  const queryData = dataOf(query);
  const [override, setOverride] = useState<{ forData: ConsoleSettings | null; settings: ConsoleSettings } | null>(null);
  const latestRef = useRef<ConsoleSettings | null>(null);
  const queryDataRef = useRef<ConsoleSettings | null>(queryData);
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  const activeOverride = override && override.forData === queryData ? override.settings : null;
  const settings = activeOverride ?? queryData;

  useEffect(() => {
    queryDataRef.current = queryData;
    if (settings) latestRef.current = settings;
  }, [queryData, settings]);

  // Sync settings pushed over WS after initial load (subscription callback into external Zustand store).
  useEffect(() => {
    let prevWs = useCluster.getState().cluster?.settings ?? null;
    return useCluster.subscribe((s) => {
      const nextWs = s.cluster?.settings ?? null;
      if (nextWs === prevWs) return;
      prevWs = nextWs;
      if (nextWs && queryDataRef.current !== null) {
        latestRef.current = nextWs;
        setOverride({ forData: queryDataRef.current, settings: nextWs });
      }
    });
  }, []);

  const saveFields: SaveSection = useCallback((draft, fields) => {
    const run = async (): Promise<ConsoleSettings> => {
      const base = latestRef.current;
      if (!base) throw new Error('Settings are not loaded yet.');
      const next = apply(base, draft, fields);
      const saved = await api.putSettings(next);
      latestRef.current = saved;
      setOverride({ forData: queryDataRef.current, settings: saved });
      useCluster.getState().setSettings(saved);
      return saved;
    };
    const result = queueRef.current.then(run, run);
    queueRef.current = result.then(() => undefined, () => undefined);
    return result;
  }, []);

  const load: ServerSettingsLoad =
    settings !== null
      ? { status: 'ready', settings }
      : query.state === 'error'
        ? { status: 'error', problem: problemOf(query.error, 'load the console settings') }
        : { status: 'loading' };

  return { load, saveFields, retry: reload };
}

export type SaveStatus = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; problem: Problem };

/** One settings section: its own draft of a few fields, validation, dirty state, Save and Revert. */
export function useSectionForm(
  current: ConsoleSettings,
  fields: readonly SettingsKey[],
  saveFields: SaveSection,
  onDirtyChange?: (dirty: boolean) => void,
  onSaved?: () => void,
) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(current));
  const draftRef = useRef<Draft>(draft);
  const [status, setStatus] = useState<SaveStatus>({ kind: 'idle' });
  const [touched, setTouched] = useState(false);
  const mountedRef = useRef(true);
  const prevCurrentRef = useRef(current);
  const onSavedRef = useRef(onSaved);

  useEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const errors = validate(draft, fields);
  const dirty = changed(current, draft, fields);
  const invalid = Object.keys(errors).length > 0;

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => { onDirtyChange?.(false); };
  }, [dirty, onDirtyChange]);

  // Sync clean fields when external settings updates arrive (e.g. another tab via WS).
  useEffect(() => {
    if (prevCurrentRef.current === current) return;
    const prev = prevCurrentRef.current;
    prevCurrentRef.current = current;
    if (status.kind === 'saving') return;
    const prevBase = toDraft(prev);
    const nextBase = toDraft(current);
    const nextDraft = { ...draftRef.current };
    let updated = false;
    for (const k of fields) {
      const clean = k === 'currency' ? nextDraft.currency.trim() === prevBase.currency : nextDraft[k] === prevBase[k];
      if (clean && nextDraft[k] !== nextBase[k]) {
        nextDraft[k] = nextBase[k];
        updated = true;
      }
    }
    if (updated) {
      draftRef.current = nextDraft;
      queueMicrotask(() => {
        if (mountedRef.current) setDraft(nextDraft);
      });
    }
  }, [current, fields, status.kind]);

  useEffect(() => {
    if (status.kind !== 'saved') return;
    const t = setTimeout(() => { setStatus({ kind: 'idle' }); }, 4000);
    return () => { clearTimeout(t); };
  }, [status]);

  const set = (k: SettingsKey, v: string) => {
    setTouched(true);
    setStatus((s) => (s.kind === 'saved' ? { kind: 'idle' } : s));
    setDraft((d) => {
      const next = { ...d, [k]: v };
      draftRef.current = next;
      return next;
    });
  };

  const submit = async () => {
    if (!dirty || invalid || status.kind === 'saving') return;
    const sent: Draft = { ...draftRef.current };
    setStatus({ kind: 'saving' });
    try {
      const saved = await saveFields(sent, fields);
      if (!mountedRef.current) return;
      const fresh = toDraft(saved);
      const editedInFlight = fields.some((k) => draftRef.current[k] !== sent[k]);
      setDraft((d) => {
        const out = { ...d };
        for (const k of fields) {
          if (d[k] === sent[k]) out[k] = fresh[k];
        }
        draftRef.current = out;
        return out;
      });
      if (!editedInFlight) {
        setTouched(false);
        setStatus({ kind: 'saved' });
        onSavedRef.current?.();
      } else {
        setStatus({ kind: 'idle' });
      }
    } catch (e) {
      if (!mountedRef.current) return;
      setStatus({ kind: 'error', problem: problemOf(e, 'save the settings') });
    }
  };

  const revert = () => {
    const base = toDraft(current);
    setDraft((d) => {
      const out = { ...d };
      for (const k of fields) out[k] = base[k];
      draftRef.current = out;
      return out;
    });
    setTouched(false);
    setStatus({ kind: 'idle' });
  };

  const dismissError = () => {
    setStatus((s) => (s.kind === 'error' ? { kind: 'idle' } : s));
  };

  return { draft, set, errors: touched ? errors : {}, dirty, invalid, status, submit, revert, dismissError };
}
