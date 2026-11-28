// Lazy chunk: /recipes. Any running or just-ended serve first, then the recipes the console found on GitHub.
// Everything it renders lives in ./recipes and stays out of the main bundle.
import { BookOpen, RotateCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../design/components/Button';
import { EmptyState } from '../design/components/EmptyState';
import { Panel } from '../design/components/Panel';
import { ProblemState } from '../design/components/ProblemState';
import { Skeleton } from '../design/components/Skeleton';
import { useNow } from '../design/useNow';
import { formatAgo } from '../lib/format';
import type { Problem, Recipe } from '../lib/types';
import { serverNow } from '../store/cluster';
import { useServes } from '../store/serve';
import { Banner } from './alerts/parts/Banner';
import { useRecipes, useServeList } from './recipes/hooks';
import { serveDomId, shownServes } from './recipes/model';
import { RecipeCard } from './recipes/RecipeCard';
import { ServeDialog } from './recipes/ServeDialog';
import { ServePanel } from './recipes/ServePanel';
import './recipes/recipes.css';

export default function Recipes() {
  const { view, loading, failure, refresh } = useRecipes();
  const servesProblem = useServeList();
  const all = useServes((s) => s.serves);
  const serves = useMemo(() => shownServes(all), [all]);
  const [picked, setPicked] = useState<Recipe | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  // A new serve appears at the top of the page, above the card that was clicked: take the reader to it.
  useEffect(() => {
    if (!started) return;
    window.scrollTo(0, 0);
    document.getElementById(serveDomId(started))?.querySelector<HTMLElement>('.panel__title')?.focus({ preventScroll: true });
  }, [started]);
  useNow(30_000); // "Updated 4 min ago"

  // GitHub could not be asked (view.problem), or the console could not (failure): either way the last list stays.
  const problem = failure?.problem ?? view?.problem ?? null;
  const recipes = view?.recipes ?? [];

  return (
    <div className="view recipes">
      <header className="recipes-intro">
        <p className="recipes-intro__text">
          A recipe is a tested way to run one model on DGX Spark: the image, the weights and the arguments, published
          as a GitHub repository. Serve starts it on your Sparks. Before anything starts, Sparkline shows the commit
          and the exact commands each node will run, and it never runs a script from the recipe.
        </p>
      </header>

      {serves.map((s) => <ServePanel key={s.id} serve={s} />)}
      {servesProblem && !failure ? <Notice problem={servesProblem} /> : null}

      {!view && loading ? (
        <ListSkeleton />
      ) : failure?.off ? (
        <Panel label="Recipes are turned off">
          <ProblemState message={failure.problem.message} cause={failure.problem.cause} fix={failure.problem.fix} onRetry={refresh} retryLabel="Check again" as="h2" />
        </Panel>
      ) : !recipes.length && problem ? (
        <Panel label="Recipes">
          <ProblemState message={problem.message} cause={problem.cause} fix={problem.fix} onRetry={refresh} as="h2" />
        </Panel>
      ) : (
        <section className="recipes-list" aria-labelledby="recipes-list-h">
          <header className="recipes-list__head">
            <div>
              <h2 id="recipes-list-h" className="t-eyebrow">{view ? `Recipes from github.com/${view.owner}` : 'Recipes'}</h2>
              {view?.fetched_ts ? <p className="recipes-list__when">Updated {formatAgo(view.fetched_ts, serverNow())}</p> : null}
            </div>
            <Button variant="secondary" size="sm" icon={<RotateCw />} disabled={loading} onClick={refresh}>
              {loading ? 'Refreshing…' : 'Refresh'}
            </Button>
          </header>
          {problem ? <Notice problem={problem} /> : null}
          {recipes.length ? (
            <ul className="recipes-cards">
              {recipes.map((r) => (
                <li key={`${r.owner}/${r.repo}`}>
                  <RecipeCard recipe={r} onServe={() => { setPicked(r); }} />
                </li>
              ))}
            </ul>
          ) : (
            <Panel label="No recipes">
              <EmptyState icon={BookOpen} title="No recipes yet">
                {view ? `github.com/${view.owner} has no repository that looks like a recipe.` : null}
              </EmptyState>
            </Panel>
          )}
        </section>
      )}

      {picked ? <ServeDialog key={picked.repo} recipe={picked} onClose={() => { setPicked(null); }} onStarted={(s) => { setPicked(null); setStarted(s.id); }} /> : null}
    </div>
  );
}

/** Something could not be refreshed while what was last known stays on screen: a warning, not an alert. */
function Notice({ problem }: { problem: Problem }) {
  return <Banner tone="warn" title={problem.message} text={[problem.cause, problem.fix].filter(Boolean).join(' ')} />;
}

function ListSkeleton() {
  return (
    <ul className="recipes-cards" aria-busy="true" aria-label="Loading the recipes">
      {Array.from({ length: 3 }, (_, i) => (
        <li key={i}>
          <div className="recipe-card material-regular recipe-card--skeleton">
            <Skeleton width="60%" height={18} />
            <Skeleton width="40%" height={12} />
            <Skeleton height={12} />
            <Skeleton width="80%" height={12} />
            <div className="recipe-card__foot"><Skeleton width={120} height={12} /><Skeleton width={80} height={28} radius={8} /></div>
          </div>
        </li>
      ))}
    </ul>
  );
}
