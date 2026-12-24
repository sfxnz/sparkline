import type { CapacityOption, CapacityRequest, CodingGoals, Recipe } from '../../lib/types';

export const K = 1024;
export const AGENT_DEFAULTS = {
  min_context: 128 * K,
  goal_context: 256 * K,
  reply_tokens: 8 * K,
  max_agents: 8,
} as const;

export const tokenLabel = (n: number) => n > 0 && n % K === 0 ? (n / K).toLocaleString('en') + 'K' : n.toLocaleString('en');
export const agentLabel = (n: number) => n === 1 ? '1 agent' : String(n) + ' agents';
export const optionLabel = (o: CapacityOption) => agentLabel(o.agents) + ' × ' + tokenLabel(o.context_tokens);

export type GoalForm = Record<keyof CodingGoals, string>;
export function goalForm(goals: CodingGoals = AGENT_DEFAULTS): GoalForm {
  return {
    min_context: tokenLabel(goals.min_context),
    goal_context: tokenLabel(goals.goal_context),
    reply_tokens: tokenLabel(goals.reply_tokens),
    max_agents: String(goals.max_agents),
  };
}

/** Context labels on the planner use binary K, unlike decimal parameter counts on model cards. */
export function tokens(text: string, max = 16 * K * K): number {
  const [, digits, unit] = /^(\d+|\d{1,3}(?:,\d{3})+)\s*([kK]?)$/.exec(text.trim()) ?? [];
  const n = Number(digits?.replaceAll(',', '')) * (unit ? K : 1);
  return Number.isSafeInteger(n) && n >= 1 && n <= max ? n : 0;
}

export function parseGoals(form: GoalForm): CodingGoals | null {
  const max_agents = Number(form.max_agents);
  const min_context = tokens(form.min_context);
  const goal_context = tokens(form.goal_context);
  const reply_tokens = tokens(form.reply_tokens);
  if (!/^[1-8]$/.test(form.max_agents.trim()) || min_context < K || goal_context < min_context ||
      reply_tokens < 1 || reply_tokens >= min_context) return null;
  return { max_agents, min_context, goal_context, reply_tokens };
}

/** A particular recipe invocation is a single instance, even if more nodes have room for replicas. */
export function recipeRequest(recipe: Recipe, assigned?: string[]): CapacityRequest | null {
  if (!recipe.capacity || recipe.servable || (assigned && (assigned.length !== recipe.capacity.ranks || new Set(assigned).size !== assigned.length))) return null;
  return {
    ...AGENT_DEFAULTS,
    profile: recipe.capacity,
    ...(recipe.min_available_gib ? { recipe_min_bytes: recipe.min_available_gib * 2 ** 30 } : {}),
    placement: recipe.capacity.ranks === 2 ? 'tp2' : 'single',
    ...(assigned ? { node_ids: assigned } : {}),
  };
}
