import { CircleCheck, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Banner, ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { NumberField } from '../../design/components/NumberField';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { Select } from '../../design/components/Select';
import { Skeleton } from '../../design/components/Skeleton';
import { Switch } from '../../design/components/Switch';
import '../../design/components/Table.css';
import { prefersReducedMotion } from '../../design/motion';
import { api, problemOf } from '../../lib/api';
import { reading } from '../../lib/llm';
import { modelServerAtPort } from '../../lib/metrics';
import type { AlertRule, Problem, Severity } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLatest } from '../../store/live';
import { registerDirtyGuard } from '../../store/ui';
import { useNodeStale } from '../shared/live';
import { InferenceRulePicker } from './InferenceRulePicker';
import { inferenceMetric, type InferenceRule } from './inferenceRules';
import {
  draftChanged,
  fromDraft,
  hasErrors,
  KIND_CONDITION,
  maskReasons,
  metricMeta,
  RULE_METRICS,
  ruleIdInError,
  toDisplay,
  toDraft,
  toggleBit,
  unitFor,
  UNITS,
  validateDraft,
  type RuleDraft,
  type RuleErrors,
} from './rules';

type Patch = Partial<Omit<RuleDraft, 'rule'>> & { rule?: Partial<AlertRule> };

function sameDraft(a: RuleDraft | undefined, b: RuleDraft | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.thresholdText === b.thresholdText &&
    a.forText === b.forText &&
    a.rule.id === b.rule.id &&
    a.rule.name === b.rule.name &&
    a.rule.enabled === b.rule.enabled &&
    a.rule.kind === b.rule.kind &&
    a.rule.metric === b.rule.metric &&
    a.rule.op === b.rule.op &&
    a.rule.threshold === b.rule.threshold &&
    a.rule.for_s === b.rule.for_s &&
    a.rule.severity === b.rule.severity
  );
}

export function RulesEditor() {
  const { load: query, reload } = useQuery('alert-rules', async () => {
    const [rules, { reset }] = await Promise.all([api.rules(), api.rulesStatus().catch(() => ({ reset: false }))]);
    return { saved: rules, reset };
  });

  const [savedOverride, setSavedOverride] = useState<{ forQuery: typeof query; saved: AlertRule[]; reset: boolean } | null>(null);
  const [draftState, setDraftState] = useState<{ forSaved: readonly AlertRule[]; drafts: RuleDraft[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ problem: Problem; ruleId: string | null } | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const tableRef = useRef<HTMLTableElement>(null);
  const addedRule = useRef<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const readyData = useMemo(() => {
    if (savedOverride && savedOverride.forQuery === query) return savedOverride;
    return query.state === 'ready' || query.state === 'refresh-failed' ? query.data : null;
  }, [savedOverride, query]);
  const saved = useMemo(() => (readyData ? readyData.saved : []), [readyData]);
  const reset = readyData?.reset ?? false;
  const drafts = useMemo(
    () => (draftState && draftState.forSaved === saved ? draftState.drafts : saved.map(toDraft)),
    [draftState, saved],
  );
  const draftsRef = useRef<RuleDraft[]>(drafts);
  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);

  const savedById = useMemo(() => new Map(saved.map((r) => [r.id, r])), [saved]);
  const rules = useMemo(() => drafts.map((d) => d.rule), [drafts]);
  const errors = useMemo(() => drafts.map((d) => validateDraft(d, savedById.get(d.rule.id))), [drafts, savedById]);
  const changed = useMemo(() => drafts.map((d) => draftChanged(d, savedById.get(d.rule.id))), [drafts, savedById]);
  const currentIds = new Set(rules.map((r) => r.id));
  const removed = saved.filter((r) => !currentIds.has(r.id));
  const dirty = changed.some(Boolean) || removed.length > 0;
  const invalid = errors.some(hasErrors);
  // After a reset, saving the rules unedited is how the user keeps them.
  const savable = dirty || reset;

  // Leaving the view with unsaved edits prompts via the shared SPA navigation & beforeunload guard.
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => registerDirtyGuard({
    id: 'alerts-rules',
    isDirty: () => dirtyRef.current,
    label: 'Alert rules',
  }), []);

  useEffect(() => {
    if (!saveError) return;
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    const rejectedRow = tableRef.current?.querySelector<HTMLTableRowElement>('tr.is-rejected');
    if (rejectedRow) {
      rejectedRow.scrollIntoView({ block: 'center', behavior });
      const input =
        rejectedRow.querySelector<HTMLElement>('.rules-name__input') ??
        rejectedRow.querySelector<HTMLElement>('input, select, button');
      input?.focus({ preventScroll: true });
      return;
    }
    errorRef.current?.scrollIntoView({ block: 'nearest', behavior });
  }, [saveError]);

  useEffect(() => {
    if (savedAt === null) return;
    const t = setTimeout(() => { setSavedAt(null); }, 4000);
    return () => { clearTimeout(t); };
  }, [savedAt]);

  const update = useCallback((i: number, patch: Patch) => {
    setSavedAt(null);
    setDraftState((prev) => {
      const ds = prev && prev.forSaved === saved ? prev.drafts : saved.map(toDraft);
      const next = ds.map((d, j) => {
        if (j !== i) return d;
        const nextRule: AlertRule = { ...d.rule, ...patch.rule };
        let nextThresholdText = patch.thresholdText ?? d.thresholdText;
        // Switching a threshold rule across incompatible units resets/restores thresholdText cleanly.
        if (
          d.rule.kind === 'threshold' &&
          patch.rule &&
          'metric' in patch.rule &&
          patch.rule.metric !== d.rule.metric
        ) {
          const oldUnit = unitFor(d.rule.metric);
          const newUnit = unitFor(nextRule.metric);
          if (oldUnit !== newUnit) {
            const orig = savedById.get(d.rule.id);
            if (orig && unitFor(orig.metric) === newUnit) {
              nextRule.threshold = orig.threshold;
              nextThresholdText = toDisplay(orig.threshold, newUnit);
            } else {
              nextRule.threshold = null;
              nextThresholdText = '';
            }
          }
        }
        return {
          ...d,
          ...patch,
          thresholdText: nextThresholdText,
          rule: nextRule,
        };
      });
      draftsRef.current = next;
      return { forSaved: saved, drafts: next };
    });
  }, [saved, savedById]);

  const focusRule = useCallback((id: string) => {
    const index = rules.findIndex((r) => r.id === id);
    if (index < 0) return;
    const row = tableRef.current?.tBodies[0]?.rows[index];
    row?.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    row?.querySelector<HTMLInputElement>('.rules-cond input')?.focus({ preventScroll: true });
  }, [rules]);

  useEffect(() => {
    if (!addedRule.current) return;
    focusRule(addedRule.current);
    addedRule.current = null;
  }, [focusRule]);

  const replaceRows = (next: RuleDraft[]) => {
    setSavedAt(null);
    setSaveError(null);
    draftsRef.current = next;
    setDraftState({ forSaved: saved, drafts: next });
  };

  const revert = () => {
    replaceRows(saved.map(toDraft));
  };

  const save = async () => {
    if (saving || invalid || !savable) return;
    const sentDrafts = draftsRef.current;
    const sentById = new Map(sentDrafts.map((d) => [d.rule.id, d]));
    setSaving(true);
    setSaveError(null);
    try {
      const result = await api.putRules(sentDrafts.map(fromDraft));
      if (!mountedRef.current) return;
      setSavedOverride({ forQuery: query, saved: result, reset: false });
      const curById = new Map(draftsRef.current.map((d) => [d.rule.id, d]));
      let editedInFlight = false;
      const reconciled: RuleDraft[] = [];
      for (const r of result) {
        const cur = curById.get(r.id);
        const sent = sentById.get(r.id);
        if (cur && sent && !sameDraft(cur, sent)) {
          editedInFlight = true;
          reconciled.push(cur);
        } else {
          reconciled.push(toDraft(r));
        }
      }
      draftsRef.current = reconciled;
      setDraftState({ forSaved: result, drafts: reconciled });
      if (!editedInFlight) setSavedAt(Date.now());
    } catch (e) {
      if (!mountedRef.current) return;
      const problem = problemOf(e, 'save the alert rules');
      setSaveError({ problem, ruleId: ruleIdInError(`${problem.message} ${problem.cause}`) });
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const changedCount = changed.filter(Boolean).length + removed.length;
  const actions = readyData ? (
    <div className="rules-actions">
      <span className="rules-actions__state t-footnote" role="status">
        {savedAt ? (
          <span className="rules-saved">
            <CircleCheck aria-hidden="true" /> Saved
          </span>
        ) : invalid && savable ? (
          'Fix the highlighted fields to save'
        ) : dirty ? (
          `${changedCount} unsaved ${changedCount === 1 ? 'change' : 'changes'}`
        ) : null}
      </span>
      <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={!dirty || saving} onClick={revert}>
        Revert
      </Button>
      <Button size="sm" variant="primary" disabled={!savable || invalid || saving} onClick={() => { void save(); }}>
        {saving ? 'Saving…' : 'Save changes'}
      </Button>
    </div>
  ) : undefined;

  const loadProblem = query.state === 'error' ? problemOf(query.error, 'load the alert rules') : null;

  return (
    <Panel className="alerts-rules" title="Rules" subtitle="Saved rules apply to every node unless a scope is shown." flush={readyData !== null} busy={query.state === 'loading'}>
      {query.state === 'loading' ? (
        <RulesSkeleton />
      ) : loadProblem ? (
        <ProblemState compact message={loadProblem.message} cause={loadProblem.cause} fix={loadProblem.fix} onRetry={reload} />
      ) : (
        <>
          {reset ? (
            <div className="rules-note">
              <Banner
                tone="warn"
                title="Alert rules were reset because the saved ones could not be read"
                text="These are the default rules. The console kept a copy of the saved ones in its database. Save to make these the saved rules."
              />
            </div>
          ) : null}
          {saveError ? (
            <div ref={errorRef} className="rules-error">
              <ProblemBanner
                problem={saveError.problem}
                action={<Button size="sm" variant="ghost" onClick={() => { setSaveError(null); }}>Dismiss</Button>}
              />
            </div>
          ) : null}
          <InferenceRulePicker
            rules={rules}
            saved={saved}
            saving={saving}
            onAdd={(rule) => {
              addedRule.current = rule.id;
              replaceRows([toDraft(rule), ...drafts]);
            }}
            onEdit={focusRule}
          />
          {removed.length ? (
            <p className="rules-note t-footnote">Removed on save — {removed.map((r) => r.name).join(', ')}. Revert to restore.</p>
          ) : null}
          <div className="table-wrap">
            <table ref={tableRef} className="table rules-table">
              <caption className="visually-hidden">Alert rules. Each row can be edited; save to apply.</caption>
              <thead>
                <tr>
                  <th scope="col" className="rules-col-on">On</th>
                  <th scope="col">Rule</th>
                  <th scope="col">Condition</th>
                  <th scope="col">For</th>
                  <th scope="col">Severity</th>
                </tr>
              </thead>
              <tbody>
                {drafts.map((d, i) => (
                  <RuleRow
                    key={d.rule.id}
                    d={d}
                    errors={errors[i] ?? {}}
                    changed={changed[i] ?? false}
                    rejected={saveError?.ruleId === d.rule.id}
                    onChange={(patch) => { update(i, patch); }}
                    saving={saving}
                    onRemove={() => { replaceRows(drafts.filter((_, j) => j !== i)); }}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {/* Sticky: Save stays in reach while editing any row of a long table. */}
          <div className={`rules-footer${dirty ? ' is-dirty' : ''}`}>{actions}</div>
        </>
      )}
    </Panel>
  );
}

const SEVERITY_OPTIONS: Severity[] = ['info', 'warning', 'critical'];
const SEVERITY_TEXT: Record<Severity, string> = { info: 'Info', warning: 'Warning', critical: 'Critical' };

interface RowProps {
  d: RuleDraft;
  errors: RuleErrors;
  changed: boolean;
  rejected: boolean;
  onChange: (patch: Patch) => void;
  saving: boolean;
  onRemove: () => void;
}

/** An enabled rule may be waiting for a metric. Keep that distinction visible after leaving the picker. */
function InferenceGap({ node, port, field }: { node: string; port: number; field: InferenceRule['field'] }) {
  const stale = useNodeStale(node);
  const gap = useLatest(node, (sample) => {
    const server = modelServerAtPort(sample, port);
    if (!sample || server === null) return 'Waiting for fresh readings';
    if (!server) return 'Waiting for this server';
    const current = reading(server, field);
    return current.kind === 'value' ? null : current.kind === 'empty' ? current.why : current.gap.label;
  });
  const note = stale ? 'Waiting for fresh readings' : gap;
  return note ? <span className="rules-gap t-footnote">{note}</span> : null;
}

function RuleRow({ d, errors, changed, rejected, onChange, saving, onRemove }: RowProps) {
  const { rule } = d;
  const name = rule.name.trim() || rule.id;
  // Always highlight errors on any invalid row that blocks Save, even if it arrived invalid from the server.
  const showErrors = changed || hasErrors(errors);
  const meta = metricMeta(rule.metric);
  const inference = rule.kind === 'threshold' && inferenceMetric(rule.metric);
  const scope = rule.nodes?.join(', ') ?? 'All nodes';
  const port = inference && (inference.port === '*' ? 'any port' : `port ${inference.port}`);
  const scopeLabel = inference ? ` on ${scope} · ${port}` : '';
  const { suffix } = UNITS[unitFor(rule.metric)];
  const knownMetric = RULE_METRICS.some((m) => m.key === rule.metric);
  const reasonsId = `rule-${rule.id}-reasons`;
  const nameErrId = `rule-${rule.id}-name-err`;
  const rejErrId = `rule-${rule.id}-rej-err`;
  const nameDescribedBy = [showErrors && errors.name ? nameErrId : null, rejected ? rejErrId : null].filter(Boolean).join(' ') || undefined;

  return (
    <tr className={`rules-row${rule.enabled ? '' : ' is-disabled'}${changed ? ' is-changed' : ''}${rejected ? ' is-rejected' : ''}`}>
      <td className="rules-col-on">
        <Switch checked={rule.enabled} onChange={(enabled) => { onChange({ rule: { enabled } }); }} label={`Enable rule: ${name}${scopeLabel}`} />
      </td>
      <td className="rules-col-name">
        <div className="rules-name">
          <input
            className="rules-name__input"
            value={rule.name}
            aria-label={`Rule name (${rule.id})`}
            aria-invalid={showErrors && errors.name ? true : undefined}
            aria-describedby={nameDescribedBy}
            onChange={(e) => { onChange({ rule: { name: e.target.value } }); }}
          />
          {changed ? <span className="rules-dot" title="Edited, not saved yet"><span className="visually-hidden">Edited, not saved yet</span></span> : null}
        </div>
        {inference ? (
          <div className="rules-scope t-footnote">
            <span>{scope} · {port}</span>
            <Button size="sm" variant="ghost" aria-label={`Remove ${name}${scopeLabel}`} disabled={saving} onClick={onRemove}>Remove</Button>
          </div>
        ) : rule.nodes ? <span className="rules-scope t-footnote">{scope}</span> : null}
        {showErrors && errors.name ? <span id={nameErrId} className="ds-error">{errors.name}</span> : null}
        {rejected ? <span id={rejErrId} className="ds-error">The console rejected this rule. See the message above.</span> : null}
      </td>
      <td className="rules-col-cond">
        {rule.kind === 'threshold' ? (
          <div className="rules-cond">
            <span className="rules-cond__word">When</span>
            <span className="rules-metric">
              {inference && !knownMetric ? (
                <span className="rules-cond__text">{meta.label}</span>
              ) : (
                <Select size="sm" aria-label={`${name}: metric${scopeLabel}`} value={rule.metric ?? ''} onChange={(e) => { onChange({ rule: { metric: e.target.value } }); }}>
                  {!knownMetric && rule.metric ? <option value={rule.metric}>{meta.label}</option> : null}
                  {RULE_METRICS.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
                </Select>
              )}
              <code className="rules-metric__key">{rule.metric}</code>
              {inference && rule.enabled && inference.port !== '*' && rule.nodes?.length === 1 && rule.nodes[0] ? (
                <InferenceGap node={rule.nodes[0]} port={Number(inference.port)} field={inference.field} />
              ) : null}
            </span>
            <span className="rules-cond__word">is</span>
            <Select size="sm" aria-label={`${name}: comparison${scopeLabel}`} value={rule.op} onChange={(e) => { onChange({ rule: { op: e.target.value === '<' ? '<' : '>' } }); }}>
              <option value=">">above</option>
              <option value="<">below</option>
            </Select>
            <NumberField
              label={`${name}: threshold${suffix ? ` in ${suffix}` : ''}${scopeLabel}`}
              unit={suffix}
              value={d.thresholdText}
              onChange={(thresholdText) => { onChange({ thresholdText }); }}
              error={showErrors ? errors.threshold : undefined}
              width={suffix.length > 4 ? '10rem' : '6.5rem'}
            />
          </div>
        ) : rule.kind === 'throttle' ? (
          <fieldset className="rules-throttle" aria-describedby={showErrors && errors.mask ? `${reasonsId}-err` : undefined}>
            <legend className="rules-cond__word">When the GPU reports any of</legend>
            <div className="rules-throttle__grid">
              {maskReasons(rule.threshold).map((r) => (
                <label key={r.bit} className="rules-check" title={r.explanation}>
                  <input type="checkbox" checked={r.checked} onChange={(e) => { onChange({ rule: { threshold: toggleBit(rule.threshold, r.bit, e.target.checked) } }); }} />
                  <span>{r.title}</span>
                </label>
              ))}
            </div>
            {showErrors && errors.mask ? <span id={`${reasonsId}-err`} className="ds-error">{errors.mask}</span> : null}
          </fieldset>
        ) : (
          <p className="rules-cond__text">{KIND_CONDITION[rule.kind]}</p>
        )}
      </td>
      <td className="rules-col-for">
        <span className="rules-field-label" aria-hidden="true">For</span>
        <NumberField label={`${name}: for how many seconds${scopeLabel}`} unit="s" value={d.forText} onChange={(forText) => { onChange({ forText }); }} error={showErrors ? errors.for_s : undefined} width="5.5rem" />
      </td>
      <td className="rules-col-sev">
        <span className="rules-field-label" aria-hidden="true">Severity</span>
        <Select size="sm" aria-label={`${name}: severity${scopeLabel}`} value={rule.severity} onChange={(e) => { onChange({ rule: { severity: e.target.value as Severity } }); }}>
          {SEVERITY_OPTIONS.map((s) => <option key={s} value={s}>{SEVERITY_TEXT[s]}</option>)}
        </Select>
      </td>
    </tr>
  );
}

function RulesSkeleton() {
  return (
    <div className="rules-skeleton">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="rules-skeleton__row">
          <Skeleton width="2.375rem" height="1.375rem" radius="0.6875rem" />
          <Skeleton width={`${9.375 + ((i * 23) % 40) / 16}rem`} height="0.875rem" />
          <Skeleton width="min(100%, 20rem)" height="1.75rem" radius="0.5rem" />
          <Skeleton width="4.5rem" height="1.75rem" radius="0.5rem" />
          <Skeleton width="5.75rem" height="1.75rem" radius="0.5rem" />
        </div>
      ))}
    </div>
  );
}
