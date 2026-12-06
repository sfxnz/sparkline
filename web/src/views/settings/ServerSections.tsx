import { Button } from '../../design/components/Button';
import { FormField } from '../../design/components/FormField';
import { NumberField } from '../../design/components/NumberField';
import { Panel } from '../../design/components/Panel';
import { ProblemBanner } from '../../design/components/ProblemBanner';
import { useToast } from '../../design/components/Toast';
import type { ConsoleSettings } from '../../lib/types';
import { costExample, type SettingsKey } from './model';
import { SectionActions, SettingRow } from './parts';
import { useSectionForm, type SaveSection } from './useServerSettings';

const ENERGY_FIELDS: readonly SettingsKey[] = ['energy_rate_per_kwh', 'currency'];
const FRESHNESS_FIELDS: readonly SettingsKey[] = ['stale_after_s', 'offline_after_s'];
const BENCH_FIELDS: readonly SettingsKey[] = ['regression_pct'];

interface Props {
  current: ConsoleSettings;
  saveFields: SaveSection;
  onDirtyChange?: (dirty: boolean) => void;
  highlighted?: boolean;
}

export function EnergySection({ current, saveFields, onDirtyChange, highlighted }: Props) {
  const { toast } = useToast();
  const f = useSectionForm(current, ENERGY_FIELDS, saveFields, onDirtyChange, () => {
    toast({ title: 'Energy settings saved', tone: 'ok' });
  });
  const example = costExample(f.draft.energy_rate_per_kwh, f.draft.currency);
  const unit = `${f.draft.currency.trim() || '£'}/kWh`;
  const rateWidth = `min(100%, calc(${Math.max(5, unit.length)}ch + 6.5rem))`;
  return (
    <form
      className="set-form"
      onSubmit={(e) => {
        e.preventDefault();
        void f.submit();
      }}
    >
      <Panel
        id="energy"
        className={highlighted ? 'set-panel--highlight' : undefined}
        title="Energy"
        subtitle="Used for the kWh cost shown next to GPU power. Only the GPU rail is metered; whole-system power is not reported."
        actions={<SectionActions dirty={f.dirty} invalid={f.invalid} status={f.status} onRevert={f.revert} />}
      >
        <div className="set-rows">
          {f.status.kind === 'error' ? (
            <ProblemBanner
              problem={f.status.problem}
              action={<Button size="sm" variant="ghost" onClick={f.dismissError}>Dismiss</Button>}
            />
          ) : null}
          <SettingRow id="set-rate" htmlFor="set-rate-input" title="Electricity price" description={example ?? 'Price you pay per kilowatt-hour.'}>
            <NumberField id="set-rate-input" describedBy="set-rate-desc" value={f.draft.energy_rate_per_kwh} onChange={(v) => { f.set('energy_rate_per_kwh', v); }} unit={unit} error={f.errors.energy_rate_per_kwh} width={rateWidth} />
          </SettingRow>
          <SettingRow id="set-cur" title="Currency" description="Symbol or code shown before costs, for example £, $, € or CHF.">
            <FormField
              id="set-cur-input"
              label={<span className="visually-hidden">Currency</span>}
              error={f.errors.currency}
              className="set-formfield"
            >
              <input
                className="input set-text"
                value={f.draft.currency}
                maxLength={8}
                autoComplete="off"
                spellCheck={false}
                aria-describedby="set-cur-desc"
                onChange={(e) => { f.set('currency', e.target.value); }}
              />
            </FormField>
          </SettingRow>
        </div>
      </Panel>
    </form>
  );
}

export function FreshnessSection({ current, saveFields, onDirtyChange, highlighted }: Props) {
  const { toast } = useToast();
  const f = useSectionForm(current, FRESHNESS_FIELDS, saveFields, onDirtyChange, () => {
    toast({ title: 'Data freshness settings saved', tone: 'ok' });
  });
  return (
    <form
      className="set-form"
      onSubmit={(e) => {
        e.preventDefault();
        void f.submit();
      }}
    >
      <Panel
        id="freshness"
        className={highlighted ? 'set-panel--highlight' : undefined}
        title="Data freshness"
        subtitle="When a node stops sending samples, its values dim and say how old they are, then it is marked offline."
        actions={<SectionActions dirty={f.dirty} invalid={f.invalid} status={f.status} onRevert={f.revert} />}
      >
        <div className="set-rows">
          {f.status.kind === 'error' ? (
            <ProblemBanner
              problem={f.status.problem}
              action={<Button size="sm" variant="ghost" onClick={f.dismissError}>Dismiss</Button>}
            />
          ) : null}
          <SettingRow id="set-stale" htmlFor="set-stale-input" title="Mark “Not reporting” after" description="No sample for this long: the node shows Not reporting and its values dim with “updated N s ago”.">
            <NumberField id="set-stale-input" describedBy="set-stale-desc" value={f.draft.stale_after_s} onChange={(v) => { f.set('stale_after_s', v); }} unit="s" error={f.errors.stale_after_s} />
          </SettingRow>
          <SettingRow id="set-offline" htmlFor="set-offline-input" title="Mark “Offline” after" description="No sample for this long: the node shows Offline and the Node offline alert can fire.">
            <NumberField id="set-offline-input" describedBy="set-offline-desc" value={f.draft.offline_after_s} onChange={(v) => { f.set('offline_after_s', v); }} unit="s" error={f.errors.offline_after_s} />
          </SettingRow>
        </div>
      </Panel>
    </form>
  );
}

export function BenchSection({ current, saveFields, onDirtyChange, highlighted }: Props) {
  const { toast } = useToast();
  const f = useSectionForm(current, BENCH_FIELDS, saveFields, onDirtyChange, () => {
    toast({ title: 'Benchmark settings saved', tone: 'ok' });
  });
  return (
    <form
      className="set-form"
      onSubmit={(e) => {
        e.preventDefault();
        void f.submit();
      }}
    >
      <Panel
        id="benchmarks"
        className={highlighted ? 'set-panel--highlight' : undefined}
        title="Benchmarks"
        subtitle="How results are compared with the baseline you set for each benchmark."
        actions={<SectionActions dirty={f.dirty} invalid={f.invalid} status={f.status} onRevert={f.revert} />}
      >
        <div className="set-rows">
          {f.status.kind === 'error' ? (
            <ProblemBanner
              problem={f.status.problem}
              action={<Button size="sm" variant="ghost" onClick={f.dismissError}>Dismiss</Button>}
            />
          ) : null}
          <SettingRow id="set-reg" htmlFor="set-reg-input" title="Regression threshold" description="Flag a result as a regression when it is worse than its baseline by more than this.">
            <NumberField id="set-reg-input" describedBy="set-reg-desc" value={f.draft.regression_pct} onChange={(v) => { f.set('regression_pct', v); }} unit="%" error={f.errors.regression_pct} />
          </SettingRow>
        </div>
      </Panel>
    </form>
  );
}
