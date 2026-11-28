import { CircleSlash, ExternalLink, Play } from 'lucide-react';
import { Button } from '../../design/components/Button';
import { InlineCode } from '../../design/components/InlineCode';
import type { Recipe } from '../../lib/types';
import { recipeName } from './model';

/** One recipe: what it serves and what it needs, with Serve, or why it cannot be served yet and the fix. */
export function RecipeCard({ recipe, onServe }: { recipe: Recipe; onServe: () => void }) {
  const name = recipeName(recipe);
  const headingId = `recipe-${recipe.owner}-${recipe.repo}`;
  const needs = [
    recipe.nodes === null ? null : recipe.nodes === 1 ? '1 Spark' : `${recipe.nodes} Sparks`,
    recipe.min_available_gib === null ? null : `${recipe.min_available_gib} GiB of free memory${recipe.nodes === 1 ? '' : ' on each Spark'}`,
  ].filter(Boolean);
  const blocked = recipe.servable;

  return (
    <article className="recipe-card material-regular" aria-labelledby={headingId}>
      <header className="recipe-card__titles">
        <h3 id={headingId} className="recipe-card__name">{name}</h3>
        {needs.length ? <p className="recipe-card__needs">Needs {needs.join(' · ')}</p> : null}
      </header>
      {recipe.description ? <p className="recipe-card__desc">{recipe.description}</p> : null}
      {recipe.models.length ? (
        <dl className="recipe-card__models">
          <dt>{recipe.models.length === 1 ? 'Model' : 'Models'}</dt>
          {recipe.models.map((m) => <dd key={m}>{m}</dd>)}
        </dl>
      ) : null}
      {blocked ? (
        <div className="recipe-card__blocked">
          <p className="recipe-card__blocked-title"><CircleSlash aria-hidden="true" />Not servable yet</p>
          <p>{blocked.message}</p>
          {blocked.cause ? <p className="recipe-card__blocked-detail"><InlineCode text={blocked.cause} /></p> : null}
          {blocked.fix ? <p className="recipe-card__blocked-detail"><span className="recipe-card__k">Fix: </span><InlineCode text={blocked.fix} /></p> : null}
        </div>
      ) : null}
      <footer className="recipe-card__foot">
        <a className="recipe-card__repo" href={recipe.url} target="_blank" rel="noreferrer">
          {recipe.owner}/{recipe.repo}
          <ExternalLink aria-hidden="true" />
          <span className="visually-hidden"> on GitHub, opens in a new tab</span>
        </a>
        {blocked ? null : (
          <Button variant="primary" size="sm" icon={<Play />} onClick={onServe} aria-label={`Serve ${name}`}>
            Serve
          </Button>
        )}
      </footer>
    </article>
  );
}
