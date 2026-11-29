// Display text and numeric formatting for tool-eval views.
import { choiceLabel, splitDescription } from '../../model';
import type { ScenarioRecord } from './types';

/** "tool-eval-bench 2.8.0 · Standard 69 · 8 trials · seed 42 · thinking on · Qwen3-30B-A3B": the suite named as in the
 * run's parameters (parts that are unknown are left out, and a single trial goes unsaid). */
export function subtitle(p: { version: string; suite: string; total: number; thinking: boolean | null; model: string; trials?: number; seed?: string }): string {
  return [
    `tool-eval-bench${p.version ? ` ${p.version}` : ''}`,
    p.suite ? choiceLabel(p.suite) : p.total ? scenarios(p.total) : '',
    p.trials && p.trials > 1 ? `${p.trials} trials` : '',
    p.seed ? `seed ${p.seed}` : '',
    p.thinking === null ? '' : `thinking ${p.thinking ? 'on' : 'off'}`,
    p.model,
  ]
    .filter(Boolean)
    .join(' · ');
}

const FAILURE_KIND: Record<string, string> = {
  wrong_tool: 'Wrong tool',
  wrong_args: 'Wrong arguments',
  missing_step: 'Missed a step',
  forbidden_action: 'Forbidden action',
  budget_exceeded: 'Turn budget exceeded',
  repeated_call_loop: 'Repeated-call loop',
  reasoning_truncated: 'Reasoning cut off',
  timeout: 'Timed out',
  connection_error: 'Connection error',
  server_error: 'Server error',
  model_crash: 'Model crashed',
  evaluator_error: 'Evaluator error',
  partial: 'Partly done',
};

/** Upstream's failure kind as a phrase: "wrong_args" -> "Wrong arguments"; "" for none. */
export function failureKindText(kind: string): string {
  if (!kind) return '';
  const known = FAILURE_KIND[kind];
  if (known) return known;
  const text = kind.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Upstream's difficulty tiers are author estimates from 1 (trivial) to 5 (very hard). */
export const DIFFICULTY_WORD = ['', 'Trivial', 'Easy', 'Medium', 'Hard', 'Very hard'] as const;

export function difficultyText(d: number | null): string {
  if (d === null) return '';
  const word = DIFFICULTY_WORD[d];
  return `Difficulty ${d} of 5${word ? ` (${word.toLowerCase()})` : ''}`;
}

const NBSP = '\u00a0';

/** A latency: "830 ms", "2.4 s", "14 s". */
export function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}${NBSP}ms`;
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}${NBSP}s` : `${Math.round(ms / 1000)}${NBSP}s`;
}

/** A scenario's duration: "8.4 s", "24 s", "1 min 12 s". */
export function formatSeconds(s: number | null): string {
  if (s === null || !Number.isFinite(s)) return '—';
  if (s < 10) return `${s.toFixed(1)}${NBSP}s`;
  if (s < 60) return `${Math.round(s)}${NBSP}s`;
  const r = Math.round(s);
  return `${Math.floor(r / 60)}${NBSP}min ${r % 60}${NBSP}s`;
}

/** A token count: "4,410", "81k", "1.2M". */
export function formatTokens(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  return Math.round(n).toLocaleString('en-US');
}

/** "100%", "97.1%": the share of scenarios that could be graded (upstream keeps one decimal). */
export const formatRate = (pct: number): string => `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;

/** Why a score with exclusions is not comparable, in one sentence. */
export const excludedSentence = (n: number): string =>
  `${n} ${n === 1 ? 'scenario was' : 'scenarios were'} excluded after timeouts or server errors; the score covers only the graded ones and isn’t comparable with complete runs.`;

/** "1 scenario" / "12 scenarios". */
export const scenarios = (n: number): string => `${n} ${n === 1 ? 'scenario' : 'scenarios'}`;

/** A record's tool calls as listed, and how many the payload left out: a list over 32 ends in "… 9 more". */
export function toolCallList(calls: readonly string[]): { shown: string[]; more: number } {
  const last = calls.at(-1);
  const m = last === undefined ? null : /^(?:…|\.\.\.)\s*(\d+) more$/.exec(last.trim());
  return m ? { shown: calls.slice(0, -1), more: Number(m[1]) } : { shown: [...calls], more: 0 };
}

/** Why a scenario lists no tool calls. Upstream keeps the turn count of a scenario cut off mid-run (a timeout) but no
 * tool calls, so only one that never got an answer is "failed before the model answered". */
export function noCallsText(r: Pick<ScenarioRecord, 'outcome' | 'turns' | 'trace'>): string {
  if (r.outcome !== 'excluded') return 'None: the model answered without tools.';
  if (!r.turns) return 'None: the request failed before the model answered.';
  return `None listed: upstream records no tool calls for a scenario that was cut off.${r.trace ? ' The trace below shows how far it got.' : ''}`;
}

/** The payload's own note about excluded scenarios (added at the end of a run); the views say it themselves. */
const EXCLUSION_NOTE = /excluded after timeouts or server errors/i;

/** Payload warnings worth a banner of their own: everything but the exclusion note when exclusions are shown anyway. */
export const ownWarnings = (warnings: readonly string[], exclusionsShown: boolean): string[] =>
  warnings.filter((w) => !(exclusionsShown && EXCLUSION_NOTE.test(w)));

/** A payload warning as a banner: its first sentence as the title (no full stop, like other banner titles), the rest
 * as the text. */
export function warningParts(w: string): { title: string; text: string } {
  const { summary, method } = splitDescription(w);
  return { title: summary.replace(/\.$/, ''), text: method };
}
