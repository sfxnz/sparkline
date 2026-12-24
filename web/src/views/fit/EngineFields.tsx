import { FileSearch } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../design/components/Button';
import { Select } from '../../design/components/Select';
import type { EngineReport } from './engineReport';
import { EMPTY_ENGINE, fromEngineReport, type EngineForm } from './profile';

const common = [
  ['context', 'Per-request limit'], ['sequences', 'Max sequences'], ['pool', 'Total KV tokens'],
] as const;
const blocks = [['partitions', 'Equal partitions'], ['block', 'Cache block tokens']] as const;

interface Props {
  form: EngineForm;
  set: (next: EngineForm, report?: EngineReport) => void;
  beforeLoad?: boolean;
  packed?: boolean;
}

/** Shared by fresh-load planning and checks of an existing server's allocated cache. */
export function EngineFields({ form, set, beforeLoad = false, packed = false }: Props) {
  const [status, setStatus] = useState<{ engine?: string; pending?: boolean; error?: boolean }>({});
  const input = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  // A different endpoint, or opting out mid-read, invalidates the parent's callback too.
  useEffect(() => () => { generation.current++; }, []);
  const read = async (file: File) => {
    const id = ++generation.current;
    setStatus({ pending: true });
    set(EMPTY_ENGINE);
    try {
      const { readEngineReport } = await import('./engineReport');
      const report = await readEngineReport(file);
      if (generation.current !== id) return;
      set(fromEngineReport(report), report);
      setStatus({ engine: report.engine });
    } catch {
      if (generation.current === id) setStatus({ error: true });
    }
  };

  return (
    <>
      <div className="fit-presets__list">
        <input type="file" hidden accept=".log,.txt,text/plain" ref={input} aria-label="Engine startup report"
          onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void read(file); }} />
        <Button size="sm" icon={<FileSearch />} onClick={() => { input.current?.click(); }}>Read startup log</Button>
        {status.engine || status.error ? (
          <Button size="sm" variant="ghost" onClick={() => { set(EMPTY_ENGINE); setStatus({}); }}>Clear limits</Button>
        ) : null}
      </div>
      {status.pending ? <p role="status">Reading startup report…</p>
        : status.error ? <p role="alert">Couldn’t verify a single supported startup. Choose one plain text log under 16 MiB or enter the numbers below.</p>
        : status.engine ? <p role="status">Read {status.engine} startup values. Verify they match this exact launch and fill in the missing fields.{beforeLoad ? ' Measure peak memory separately on the busiest rank.' : ''}</p>
        : <p>Read a saved vLLM, llama.cpp or TensorFold startup log, or enter the limits below. The file and its name stay in your browser.</p>}
      <div className="coding-profile__fields">
        {beforeLoad ? (
          <>
            <label htmlFor="capacity-ranks">Deployment
              <Select id="capacity-ranks" disabled={status.pending} value={form.ranks} onChange={(e) => { set({ ...form, ranks: e.target.value }); }}>
                <option value="" disabled>Choose ranks…</option>
                <option value="1">One rank</option>
                <option value="2">Two Sparks · TP2</option>
              </Select>
            </label>
            <label>Reserved GiB per rank<input className="input num" disabled={status.pending} value={form.memory}
              onChange={(e) => { set({ ...form, memory: e.target.value }); }} /></label>
          </>
        ) : null}
        <label htmlFor="cache-method">Cache accounting
          <Select id="cache-method" disabled={status.pending} value={form.whole ? 'windows' : 'blocks'}
            onChange={(e) => {
              // A startup equivalent and a divisible token pool have different units.
              // Make an explicit re-entry necessary even after editing some of the imported fields.
              if (status.engine) setStatus({});
              set({ ...form, whole: e.target.value === 'windows', pool: '', block: '1', partitions: '1' });
            }}>
            <option value="blocks">Token blocks</option>
            <option value="windows">{packed ? '1214 packed cache' : 'Full windows'}</option>
          </Select>
        </label>
        {[...common, ...(form.whole ? [] : blocks)].map(([key, label]) => (
          <label key={key}>{label}
            <input className="input num" disabled={status.pending} value={form[key]} onChange={(e) => {
              // The equivalent token count was measured at one specific window.
              const resetPool = form.whole && key === 'context';
              set({ ...form, [key]: e.target.value, ...(resetPool ? { pool: '' } : {}) });
            }} />
          </label>
        ))}
      </div>
      {packed ? (
        <p>Projected per-stream cache cost includes two in-flight prefill batches and speculative positions. Editing limits restores generic accounting.</p>
      ) : form.whole ? (
        <p>For an equivalent token count reported at the configured window, only complete windows count. Changing the per-request limit clears the total. Use the count reported at the new limit.</p>
      ) : (
        <p>Use token blocks only for a confirmed divisible cache. Enter its usable tokens once across all ranks. Use one partition for a shared pool, or one per fixed slot. Otherwise choose Full windows.</p>
      )}
    </>
  );
}
