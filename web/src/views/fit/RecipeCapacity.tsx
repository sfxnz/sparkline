import type { Recipe } from '../../lib/types';
import { optionLabel, recipeRequest, tokenLabel } from './goals';
import { useCodingPlan } from './useCodingPlan';

/** Read the pinned preflight manifest and the current rank choices, never the cached catalog entry. */
export function RecipeCapacity({ recipe, assigned }: { recipe: Recipe; assigned: string[] }) {
  const request = recipeRequest(recipe, assigned);
  const { live, load } = useCodingPlan(request);
  if (!request || !recipe.capacity) return null;
  const choice = load.state === 'ready' ? load.data.recommended : null;
  return (
    <section className="serve-sec">
      <h3 className="serve-sec__h">Coding agents on these nodes</h3>
      <p className="serve-sec__text">
        {choice ? (
          <><strong>{optionLabel(choice)}</strong> · {tokenLabel(choice.input_tokens)} input and 8K reply per agent.</>
        ) : !live ? 'Waiting for a live connection.' : load.state === 'loading' ? 'Checking memory…'
          : load.state === 'ready' ? load.data.issue : 'Memory estimate unavailable.'}
        {' '}Based on the recipe’s {tokenLabel(recipe.capacity.pool_tokens)} total cache tokens and current free memory. Confirm speed after launch.
      </p>
    </section>
  );
}
